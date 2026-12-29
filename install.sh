#!/usr/bin/env bash
# install.sh — Turnkey Empyrean Studio installer for AMD ROCm Linux workstations.
# Safe & idempotent: never overwrites an existing fleet.yaml or systemd service.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${HOME}/.local"
DRY_RUN=0
SKIP_BUILD=0
NO_SERVICE=0

usage() {
  cat <<'EOF'
Empyrean Studio installer

Usage:
  ./install.sh [options]

Options:
  --dry-run        Print planned actions without making any changes
  --skip-build     Skip CMake/HIP engine build (useful if already built)
  --no-service     Do not install or enable the systemd --user service
  --prefix <dir>   Install CLI launcher into <dir>/bin (default: ~/.local)
  -h, --help       Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --no-service) NO_SERVICE=1; shift ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --prefix=*) PREFIX="${1#--prefix=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage; exit 1 ;;
  esac
done

run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  [dry-run] $*"
  else
    "$@"
  fi
}

echo "==> Empyrean Studio installer (repo: $REPO_ROOT)"

# 1. Prerequisite checks
MISSING=()
for tool in cmake ninja node npm python3 curl; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    MISSING+=("$tool")
  fi
done
if [[ "${#MISSING[@]}" -gt 0 ]]; then
  echo "ERROR: missing required tools: ${MISSING[*]}" >&2
  echo "Install them first (e.g. sudo apt install cmake ninja-build python3 curl nodejs npm)." >&2
  exit 1
fi

NODE_MAJOR=$(node -p "process.versions.node.split('.')[0]" 2>/dev/null || echo 0)
if [[ "$NODE_MAJOR" -lt 20 ]]; then
  echo "ERROR: Node.js >= 20 required (found v$(node -v))." >&2
  exit 1
fi

# ROCm may live outside /opt/rocm (TheRock wheels, ROCM_PATH, custom prefixes).
# Probe the same roots the engine's /admin/setup does so a nonstandard install
# doesn't get a false "ROCm missing" warning.
ROCM_PREFIX=""
ROCM_CANDIDATES=()
[[ -n "${ROCM_PATH:-}" ]] && ROCM_CANDIDATES+=("$ROCM_PATH")
if [[ -n "${CMAKE_PREFIX_PATH:-}" ]]; then
  IFS=':' read -ra _cp_entries <<< "$CMAKE_PREFIX_PATH"
  for e in "${_cp_entries[@]}"; do
    [[ "${e,,}" == *rocm* ]] && ROCM_CANDIDATES+=("$e")
  done
fi
for cand in "${ROCM_CANDIDATES[@]}" "/opt/rocm"; do
  [[ -n "$cand" && -d "$cand" ]] && { ROCM_PREFIX="$cand"; break; }
done
if command -v hipconfig >/dev/null 2>&1 || command -v rocminfo >/dev/null 2>&1; then
  ROCM_PREFIX="${ROCM_PREFIX:-$(dirname "$(command -v hipconfig 2>/dev/null || command -v rocminfo)")/..}"
fi
if [[ -n "$ROCM_PREFIX" && -d "$ROCM_PREFIX" ]]; then
  echo "  ROCm root             : $ROCM_PREFIX"
else
  echo "WARN: no ROCm installation found (/opt/rocm, ROCM_PATH, or CMAKE_PREFIX_PATH) — HIP build requires AMD ROCm."
fi
if [[ ! -e /dev/kfd ]]; then
  echo "WARN: /dev/kfd not accessible — ensure your user is in the 'render' and 'video' groups."
fi

# 2. Auto-detect AMD GPU gfx target
detect_gfx() {
  if command -v rocminfo >/dev/null 2>&1; then
    local g
    g=$(rocminfo 2>/dev/null | grep -oE 'gfx[0-9]+' | head -n 1 || true)
    if [[ -n "$g" ]]; then printf '%s' "$g"; return; fi
  fi
  if [[ -r /sys/class/kfd/kfd/topology/nodes/1/properties ]]; then
    local gv
    gv=$(awk '/^gfx_target_version/{print $2}' /sys/class/kfd/kfd/topology/nodes/1/properties 2>/dev/null || true)
    if [[ -n "$gv" && "$gv" -gt 10000 ]]; then
      local maj=$(( gv / 10000 ))
      local min=$(( (gv / 100) % 100 ))
      local stp=$(( gv % 100 ))
      printf 'gfx%d%x%x' "$maj" "$min" "$stp"
      return
    fi
  fi
  printf ''
}

GFX_TARGET="$(detect_gfx)"
echo "  Detected GPU target : ${GFX_TARGET:-unknown (CMake auto-detect)}"

# 3. Build engine (HIP)
if [[ "$SKIP_BUILD" -eq 0 ]]; then
  BUILD_DIR="$REPO_ROOT/engine/build"
  echo "==> Building Empyrean engine in $BUILD_DIR ..."
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  [dry-run] cmake -S $REPO_ROOT/engine -B $BUILD_DIR -G Ninja -DRADIANCE_HIP=ON ${GFX_TARGET:+-DCMAKE_HIP_ARCHITECTURES=$GFX_TARGET}"
    echo "  [dry-run] cmake --build $BUILD_DIR --target radiance -j$(nproc)"
  else
    CMAKE_ARGS=(-S "$REPO_ROOT/engine" -B "$BUILD_DIR" -G Ninja -DRADIANCE_HIP=ON)
    [[ -n "$GFX_TARGET" ]] && CMAKE_ARGS+=(-DCMAKE_HIP_ARCHITECTURES="$GFX_TARGET")
    # Non-/opt/rocm installs (ROCM_PATH, TheRock): put the SDK's bin on PATH and
    # hand its prefix to CMake, otherwise hipcc/CMake can't find the toolchain.
    if [[ -n "$ROCM_PREFIX" && "$ROCM_PREFIX" != "/opt/rocm" ]]; then
      export PATH="$ROCM_PREFIX/bin:$PATH"
      CMAKE_ARGS+=(-DCMAKE_PREFIX_PATH="$ROCM_PREFIX")
      echo "  Using ROCm prefix     : $ROCM_PREFIX"
    fi
    cmake "${CMAKE_ARGS[@]}"
    cmake --build "$BUILD_DIR" --target radiance -j"$(nproc)"
  fi
else
  echo "==> Skipping engine build (--skip-build)"
fi

# 4. Install TUI / CLI dependencies
echo "==> Installing operator CLI dependencies ..."
if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "  [dry-run] npm --prefix $REPO_ROOT/tui install"
else
  npm --prefix "$REPO_ROOT/tui" install
fi

# Native mesh/tunnel binary — the TUI warns "empyrean-mesh binary not found" when
# this is skipped, and a turnkey install shouldn't leave that dangling.
if command -v cargo >/dev/null 2>&1; then
  echo "==> Building native empyrean-mesh (radcore PQC tunnel) ..."
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  [dry-run] cargo build --release --manifest-path $REPO_ROOT/tui/radcore/Cargo.toml"
  else
    cargo build --release --manifest-path "$REPO_ROOT/tui/radcore/Cargo.toml" \
      || echo "WARN: radcore build failed — mesh/tunnel features unavailable until it succeeds."
  fi
else
  echo "Note: 'cargo' not found — install the Rust toolchain for the native empyrean-mesh tunnel binary."
fi

# 5. Install CLI wrapper & desktop entry
BIN_DIR="$PREFIX/bin"
WRAPPER="$BIN_DIR/empyrean"
echo "==> Installing CLI launcher at $WRAPPER ..."
run mkdir -p "$BIN_DIR"
if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "  [dry-run] write executable wrapper $WRAPPER -> $REPO_ROOT/tui/src/index.ts"
else
  cat > "$WRAPPER" <<EOF
#!/bin/sh
# empyrean — Empyrean Studio & fleet CLI launcher
exec node --no-warnings "$REPO_ROOT/tui/src/index.ts" "\$@"
EOF
  chmod +x "$WRAPPER"
fi

DESKTOP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP_FILE="$DESKTOP_DIR/empyrean-studio.desktop"
run mkdir -p "$DESKTOP_DIR"
if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "  [dry-run] write desktop launcher $DESKTOP_FILE"
else
  cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=Empyrean Studio
Comment=Local AMD AI inference studio & fleet control center
Exec=$WRAPPER studio
Icon=applications-system
Terminal=false
Categories=Development;Utility;
EOF
fi

# 6. Starter ~/.config/empyrean/fleet.yaml (only if absent)
CFG_DIR="$HOME/.config/empyrean"
CFG_FILE="$CFG_DIR/fleet.yaml"
TEMPLATE_YAML="$REPO_ROOT/engine/deploy/examples/fleet.example.yaml"
HOST_SHORT="$(hostname -s 2>/dev/null || hostname || echo local)"

if [[ -f "$CFG_FILE" ]]; then
  echo "==> Keeping existing fleet config at $CFG_FILE"
elif [[ -f "$TEMPLATE_YAML" ]]; then
  echo "==> Creating starter fleet config at $CFG_FILE ..."
  run mkdir -p "$CFG_DIR" "$HOME/models/radiance-rad" "$HOME/.cache/empyrean"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  [dry-run] render $TEMPLATE_YAML -> $CFG_FILE (hostname=$HOST_SHORT)"
  else
    sed "s/HOSTNAME_PLACEHOLDER/$HOST_SHORT/g" "$TEMPLATE_YAML" > "$CFG_FILE"
  fi
fi

# 7. systemd --user service (only if absent and not --no-service)
UNIT_DIR="$HOME/.config/systemd/user"
UNIT_FILE="$UNIT_DIR/empyrean-fleet.service"
UNIT_TEMPLATE="$REPO_ROOT/engine/deploy/examples/empyrean-fleet.service.example"

if [[ "$NO_SERVICE" -eq 1 ]]; then
  echo "==> Skipping systemd service (--no-service)"
elif [[ -f "$UNIT_FILE" ]]; then
  echo "==> Keeping existing systemd unit at $UNIT_FILE"
elif [[ -f "$UNIT_TEMPLATE" ]] && command -v systemctl >/dev/null 2>&1; then
  echo "==> Installing systemd --user service at $UNIT_FILE ..."
  run mkdir -p "$UNIT_DIR"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "  [dry-run] render $UNIT_TEMPLATE -> $UNIT_FILE"
    echo "  [dry-run] systemctl --user daemon-reload && systemctl --user enable --now empyrean-fleet.service"
  else
    sed "s|ENGINE_SCRIPTS_DIR_PLACEHOLDER|$REPO_ROOT/engine/scripts|g" "$UNIT_TEMPLATE" > "$UNIT_FILE"
    systemctl --user daemon-reload
    systemctl --user enable --now empyrean-fleet.service
  fi
fi

echo ""
echo "Done! Quickstart:"
echo "  empyrean                                   # open Empyrean Studio"
echo "  empyrean doctor                            # verify GPU, IOMMU, swap, & ports"
echo "  empyrean add <hf-org/repo-or-local-path>   # add, convert & auto-tune a model"
echo "  curl -fsSL http://${HOST_SHORT}.local:8098/connect.sh | bash   # pair another workstation"
