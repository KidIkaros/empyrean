#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# the rebrand's binary and env duality, same rule as the engine's rad_env shim:
# the empyrean form wins wherever it exists, the radiance form keeps working.
if [[ -x "$REPO_ROOT/build/bin/empyrean" ]]; then
  RADIANCE_BIN="$REPO_ROOT/build/bin/empyrean"
else
  RADIANCE_BIN="$REPO_ROOT/build/bin/radiance"
fi
RADIANCE_HOME="${EMPYREAN_HOME:-${RADIANCE_HOME:-$REPO_ROOT/build/radiance_home}}"
DEPLOY_DIR="$REPO_ROOT/deploy/rx9060xt"

# fleet.yaml resolution: the XDG canonical home wins when present — fresh wizard-driven
# installs write ~/.config/empyrean/fleet.yaml and never touch the repo; deployments that
# predate the wizard keep their in-repo file because no XDG copy exists to shadow it.
fleet_yaml_path() {
  local xdg="$HOME/.config/empyrean/fleet.yaml"
  if [[ -f "$xdg" ]]; then printf '%s' "$xdg"; else printf '%s' "$DEPLOY_DIR/fleet.yaml"; fi
}

# Operator secrets (API key for non-loopback binds) — 0600 file, never committed.
# empyrean config home first, radiance as the pre-rebrand fallback.
for secrets in "$HOME/.config/empyrean/fleet.env" "$HOME/.config/radiance/fleet.env"; do
  if [[ -f "$secrets" ]]; then
    # shellcheck disable=SC1090,SC1091
    source "$secrets"
    break
  fi
done
# normalize the key's dual-read once: downstream uses RADIANCE_API_KEY uniformly
RADIANCE_API_KEY="${EMPYREAN_API_KEY:-${RADIANCE_API_KEY:-}}"

resolve_rad_dir() {
  if [[ -n "${RADIANCE_RAD_DIR:-}" ]]; then
    printf '%s\n' "$RADIANCE_RAD_DIR"
    return
  fi
  shopt -s nullglob
  local candidate
  for candidate in /mnt/*/radiance-rad /media/*/*/radiance-rad /media/*/*/*/radiance-rad "$HOME/models/radiance-rad"; do
    if [[ -d "$candidate" ]]; then
      shopt -u nullglob
      printf '%s\n' "$candidate"
      return
    fi
  done
  shopt -u nullglob
  printf '%s\n' "$HOME/models/radiance-rad"
}

RAD_DIR="$(resolve_rad_dir)"
# empyrean-first dual-read; the cache dir itself migrated with a symlink bridge at the
# old location, so either spelling of an operator-set override keeps working
STATE_DIR="${EMPYREAN_STATE_DIR:-${RADIANCE_STATE_DIR:-$HOME/.cache/empyrean/rx9060xt}}"

PID_FILE="/tmp/rx9060xt-radiance.pid"
LOG_FILE="/tmp/rx9060xt-radiance.log"
META_FILE="/tmp/rx9060xt-radiance.meta"
RUNTIME_YAML="/tmp/rx9060xt-radiance-active.yaml"

TUNE_NAME="gfx1200-x1-AMD_Radeon_RX_9060_XT.tune"

usage() {
  cat <<'EOF'
rx9060xt-serve.sh — Manage tuned Radiance inference on RX 9060 XT (16 GiB, gfx1200)

Usage:
  scripts/rx9060xt-serve.sh list
  scripts/rx9060xt-serve.sh start <preset|yaml|rad-path> [--host ADDR] [--port N] [--ctx N] [--kv i8|i4r|bf16] [--api-key KEY]
  scripts/rx9060xt-serve.sh check [preset|yaml]
  scripts/rx9060xt-serve.sh reload
  scripts/rx9060xt-serve.sh dashboard   # open the operator UI, key handed over automatically
  scripts/rx9060xt-serve.sh status
  scripts/rx9060xt-serve.sh logs [-f]
  scripts/rx9060xt-serve.sh stop [--force]
  scripts/rx9060xt-serve.sh help

Built-in high-context (65536) presets:
  fleet      Always-on multi-model fleet (auto-load/unload, prefix save, hot reload)
  gemma4     Gemma-4-E4B W4A8 (64K i8 KV; fastest dense + vision)
  qwen38     Qwen3.8-27B IQ3R-S-V4 + DFlash2 (64K i4r KV, vision tower in RAM)
  qwen4      Qwen4-35B-A3B IQ6R + MTP (64K i8 KV, expert_tiered + E4M3 disk PLE)
  qwen4-df2  Qwen4-35B-A3B IQ6R + DFlash2 (64K i8 KV, expert_tiered + pin-top 0.34)

Defaults:
  --host 127.0.0.1 --port 8098 (avoids rxinfer on 8099 and llama-router on 8097)

LAN workstation access:
  scripts/rx9060xt-serve.sh start qwen38 --host 0.0.0.0 --port 8098
  curl http://<LAN-IP>:8098/v1/models

OpenAI-compatible base URL:
  http://127.0.0.1:8098/v1
EOF
}

sync_tune_cache() {
  local src="$DEPLOY_DIR/$TUNE_NAME"
  local dst_dir="$RADIANCE_HOME/tune"
  local dst="$dst_dir/$TUNE_NAME"
  if [[ -f "$src" ]]; then
    mkdir -p "$dst_dir"
    if [[ ! -f "$dst" || "$src" -nt "$dst" ]]; then
      cp "$src" "$dst"
    fi
  fi
}

is_alive() {
  local pid="$1"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null || return 1
  # a pid file outlives its process and pids get recycled: aliveness alone would let `stop`
  # sigterm whatever innocent process now owns the number. only the real binary counts.
  local exe
  exe="$(readlink "/proc/$pid/exe" 2>/dev/null)" || return 1
  # a binary rebuilt underneath a running server reads as "radiance (deleted)" — that is
  # still radiance, and refusing to see it leaves duplicates sharing the port
  exe="${exe% (deleted)}"
  # empyrean alongside radiance: the rebrand renames the engine binary, and a server
  # started from a build either side of it is equally the serving fleet
  [[ "${exe##*/}" == "radiance" || "${exe##*/}" == "empyrean" ]]
}

read_pid() {
  if [[ -f "$PID_FILE" ]]; then
    cat "$PID_FILE" 2>/dev/null || true
  fi
}

vram_summary() {
  if command -v rocm-smi >/dev/null 2>&1; then
    rocm-smi --showmeminfo vram 2>/dev/null | grep -E 'Total|Used' || true
  elif command -v amd-smi >/dev/null 2>&1; then
    amd-smi metric -m 2>/dev/null | head -n 12 || true
  else
    echo "(rocm-smi / amd-smi not found)"
  fi
}

detect_lan_ip() {
  local ip
  for ip in $(hostname -I 2>/dev/null || true); do
    if [[ "$ip" == *.* && "$ip" != 100.* && "$ip" != 127.* ]]; then
      printf '%s\n' "$ip"
      return
    fi
  done
  printf '127.0.0.1\n'
}

# Read free/total VRAM in MiB straight from sysfs (no rocm-smi dependency).
# Prints "<free_mib> <total_mib>" on success, nothing otherwise.
vram_free_mib() {
  local card total used
  for card in /sys/class/drm/card[0-9]*/device/mem_info_vram_total; do
    [[ -r "$card" ]] || continue
    total="$(cat "$card" 2>/dev/null || true)"
    used="$(cat "${card%mem_info_vram_total}mem_info_vram_used" 2>/dev/null || true)"
    if [[ "$total" =~ ^[0-9]+$ && "$used" =~ ^[0-9]+$ && "$total" -gt 0 ]]; then
      printf '%s %s\n' "$(( (total - used) / 1048576 ))" "$(( total / 1048576 ))"
      return 0
    fi
  done
  return 1
}

# The free-VRAM floor gate (exercised by tests/serve_script_test.sh). A dying
# generation's VRAM release lags its process death driver-side by seconds, so a hard
# refusal here turned every close restart into a spurious failure — the 2026-12-19
# cascade began exactly there: the operator saw "failure", systemd quietly retried,
# and two control authorities fought. Poll through the transient; refuse only when
# the pressure outlasts the window — a genuinely full GPU stays full.
wait_for_vram_floor() {
  local floor_mib="$1" timeout_s="$2"
  local vram_info free_mib total_mib waited=0
  vram_info="$(vram_free_mib)" || return 0   # no sysfs truth -> no opinion here
  free_mib="${vram_info%% *}"
  total_mib="${vram_info##* }"
  while [[ "$free_mib" -lt "$floor_mib" && "$waited" -lt "$timeout_s" ]]; do
    if [[ "$waited" -eq 0 ]]; then
      echo "GPU VRAM free: ${free_mib} MiB of ${total_mib} MiB — below the start floor; waiting for a dying generation's release..."
    fi
    sleep 3
    waited=$((waited + 3))
    vram_info="$(vram_free_mib)" || break
    free_mib="${vram_info%% *}"
    total_mib="${vram_info##* }"
  done
  echo "GPU VRAM free: ${free_mib} MiB of ${total_mib} MiB before load"
  if [[ "$free_mib" -lt "$floor_mib" ]]; then
    echo "Error: only ${free_mib} MiB VRAM free after ${waited}s — the GPU is genuinely full (another process holds it)." >&2
    echo "       Free the GPU first (or use '$0 stop --force'), then retry." >&2
    return 1
  fi
  return 0
}

cmd_list() {
  echo "Built-in presets ($DEPLOY_DIR):"
  printf "  %-10s -> %s\n" "fleet"  "$DEPLOY_DIR/fleet.yaml"
  printf "  %-10s -> %s\n" "gemma4" "$DEPLOY_DIR/gemma4-e4b-highctx.yaml"
  printf "  %-10s -> %s\n" "qwen38" "$DEPLOY_DIR/qwen3.8-27b-highctx.yaml"
  printf "  %-10s -> %s\n" "qwen4"  "$DEPLOY_DIR/qwen4-35b-iq6r-highctx.yaml"
  printf "  %-10s -> %s\n" "qwen4-df2" "$DEPLOY_DIR/qwen4-35b-iq6r-df2-highctx.yaml"
  echo ""
  echo "Local .rad containers ($RAD_DIR):"
  if [[ -d "$RAD_DIR" ]]; then
    ls -lh "$RAD_DIR"/*.rad 2>/dev/null || echo "  (none found)"
  else
    echo "  (directory not mounted: $RAD_DIR)"
  fi
}

cmd_stop() {
  local force=0
  if [[ "${1:-}" == "--force" ]]; then
    force=1
  fi
  local pid
  pid="$(read_pid)"
  if [[ -z "$pid" ]]; then
    echo "No PID file at $PID_FILE; checking if any running server was started without it."
    exit 0
  fi
  if ! is_alive "$pid"; then
    echo "Stale PID file ($pid not running); removing $PID_FILE."
    rm -f "$PID_FILE" "$META_FILE"
    exit 0
  fi
  echo "Stopping empyrean (PID $pid)..."
  if [[ "$force" -eq 1 ]]; then
    kill -9 "$pid" 2>/dev/null || true
  else
    kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 200); do
      if ! is_alive "$pid"; then
        break
      fi
      sleep 0.5
    done
    if is_alive "$pid"; then
      echo "Process $pid did not exit after 100s; sending SIGKILL..."
      kill -9 "$pid" 2>/dev/null || true
      for _ in $(seq 1 60); do
        if ! is_alive "$pid"; then
          break
        fi
        sleep 0.5
      done
      if is_alive "$pid"; then
        echo "Process $pid is still in kernel wait 30s after SIGKILL; leaving the pid files so status does not lie." >&2
        exit 1
      fi
    fi
  fi
  rm -f "$PID_FILE" "$META_FILE"
  echo "Stopped."
  vram_summary
}

cmd_status() {
  local pid
  pid="$(read_pid)"
  if [[ -n "$pid" ]] && is_alive "$pid"; then
    local host="127.0.0.1"
    local port="8098"
    local target="unknown"
    local api_key_set="0"
    if [[ -f "$META_FILE" ]]; then
      # shellcheck disable=SC1090
      source "$META_FILE"
    fi
    local probe_host="$host"
    local listen_desc="${host}:${port}"
    if [[ "$probe_host" == "0.0.0.0" || "$probe_host" == "::" ]]; then
      probe_host="127.0.0.1"
      listen_desc="all-interfaces (LAN: $(detect_lan_ip):${port})"
    fi
    echo "Status: RUNNING (PID $pid, preset/model=$target, listen=${listen_desc})"
    local health_json=""
    if health_json="$(curl -fsS --max-time 3 "http://${probe_host}:${port}/health" 2>/dev/null)"; then
      echo "Health: $health_json"
    else
      echo "Health: endpoint http://${probe_host}:${port}/health is still starting or unreachable."
    fi
    if [[ "$api_key_set" == "1" ]]; then
      if [[ -n "${RADIANCE_API_KEY:-}" ]]; then
        if curl -fsS --max-time 3 -H "Authorization: Bearer $RADIANCE_API_KEY" "http://${probe_host}:${port}/v1/models" 2>/dev/null; then
          echo ""
        else
          echo "Endpoint http://${probe_host}:${port}/v1/models is still loading or unreachable (see logs)."
        fi
      else
        echo "API auth enabled (set RADIANCE_API_KEY to query /v1/models)."
      fi
    elif curl -fsS --max-time 3 "http://${probe_host}:${port}/v1/models" 2>/dev/null; then
      echo ""
    else
      echo "Endpoint http://${probe_host}:${port}/v1/models is still loading or unreachable (see logs)."
    fi
  else
    echo "Status: STOPPED"
    [[ -f "$PID_FILE" ]] && rm -f "$PID_FILE" "$META_FILE"
  fi
  echo "GPU VRAM:"
  vram_summary
}

cmd_logs() {
  if [[ ! -f "$LOG_FILE" ]]; then
    echo "No log file at $LOG_FILE"
    exit 1
  fi
  if [[ "${1:-}" == "-f" ]]; then
    tail -n 60 -f "$LOG_FILE"
  else
    tail -n 80 "$LOG_FILE"
  fi
}

render_preset_yaml() {
  local base_yaml="$1"
  local dst_yaml="$2"
  local host="$3"
  local port="$4"
  local ctx="$5"
  local kv="$6"
  local api_key="$7"
  mkdir -p "$STATE_DIR"
  python3 - "$base_yaml" "$dst_yaml" "$host" "$port" "$ctx" "$kv" "$api_key" "$RAD_DIR" "$DEPLOY_DIR" "$STATE_DIR" <<'PY'
import sys
src, dst, host, port, ctx, kv, api_key, rad_dir, deploy_dir, state_dir = sys.argv[1:11]
lines = open(src).read().splitlines()
out = []
in_server = False
in_model = False
saw_host = False
saw_port = False
saw_apikey = False
for raw_line in lines:
    line = (
        raw_line.replace("${RADIANCE_RAD_DIR}", rad_dir)
        .replace("${RADIANCE_DEPLOY_DIR}", deploy_dir)
        .replace("${RADIANCE_STATE_DIR}", state_dir)
    )
    if line.startswith("server:"):
        in_server = True
        in_model = False
        out.append(line)
        continue
    if line and not line[0].isspace() and not line.startswith("server:"):
        if in_server:
            if not saw_host: out.append(f"  host: {host}")
            if not saw_port: out.append(f"  port: {port}")
            if api_key and not saw_apikey: out.append("  api-key-env: RADIANCE_API_KEY")
        in_server = False
        in_model = line.startswith("models:")
        out.append(line)
        continue
    if in_server:
        s = line.strip()
        if s.startswith("host:"):
            out.append(f"  host: {host}"); saw_host = True; continue
        if s.startswith("port:"):
            out.append(f"  port: {port}"); saw_port = True; continue
        if s.startswith("api-key:") or s.startswith("api-key-env:"):
            if api_key:
                if not saw_apikey:
                    out.append("  api-key-env: RADIANCE_API_KEY")
                    saw_apikey = True
            else:
                out.append(line)
            continue
    if in_model:
        s = line.strip()
        if ctx and s.startswith("max-model-len:"):
            indent = line[:len(line) - len(line.lstrip())]
            out.append(f"{indent}max-model-len: {ctx}"); continue
        if kv and s.startswith("kv-cache-dtype:"):
            indent = line[:len(line) - len(line.lstrip())]
            out.append(f"{indent}kv-cache-dtype: {kv}"); continue
    out.append(line)
if in_server:
    if not saw_host: out.append(f"  host: {host}")
    if not saw_port: out.append(f"  port: {port}")
    if api_key and not saw_apikey: out.append("  api-key-env: RADIANCE_API_KEY")
with open(dst, "w") as f:
    f.write("\n".join(out) + "\n")
PY
}

cmd_check() {
  local target="${1:-qwen38}"
  local base_yaml=""
  case "$target" in
    fleet|all|multi) base_yaml="$(fleet_yaml_path)" ;;
    gemma4|gemma4-e4b) base_yaml="$DEPLOY_DIR/gemma4-e4b-highctx.yaml" ;;
    qwen38|qwen3.8|qwen3.8-27b) base_yaml="$DEPLOY_DIR/qwen3.8-27b-highctx.yaml" ;;
    qwen4|qwen4-35b|qwen4-iq6r) base_yaml="$DEPLOY_DIR/qwen4-35b-iq6r-highctx.yaml" ;;
    qwen4-df2|df2|qwen4-dflash) base_yaml="$DEPLOY_DIR/qwen4-35b-iq6r-df2-highctx.yaml" ;;
    *.yaml|*.yml) base_yaml="$target" ;;
    *) echo "Unknown preset: $target" >&2; exit 1 ;;
  esac
  local tmp_yaml
  tmp_yaml="$(mktemp /tmp/rx9060xt-check-XXXXXX.yaml)"
  trap 'rm -f "$tmp_yaml"' RETURN
  render_preset_yaml "$base_yaml" "$tmp_yaml" "127.0.0.1" "8098" "" "" ""
  RADIANCE_HOME="$RADIANCE_HOME" "$RADIANCE_BIN" --config "$tmp_yaml" --check
}

cmd_start() {
  # Concurrent starts share one pid/meta pair; without serialization, a losing generation's
  # error path can delete the winner's ownership files while its engine lives on unsupervised
  # (the 2026-12-19 systemd/TUI race). Hold one start lock for the whole bring-up. FD 200 is
  # explicitly closed in the long-lived engine child below so the lock dies with this script,
  # not with the server generation it launches.
  local lock_file="${PID_FILE}.start.lock"
  exec 200>"$lock_file"
  if ! flock -n 200; then
    echo "Error: another empyrean start is still in flight; refusing to race it." >&2
    echo "       Wait for it to finish, or inspect '$0 status' and '$0 logs' first." >&2
    exit 1
  fi

  if [[ $# -lt 1 ]]; then
    echo "Error: specify a preset (fleet|gemma4|qwen38|qwen4|qwen4-df2), YAML file, or .rad path." >&2
    exit 1
  fi
  local target="$1"
  shift

  local host=""
  local port="8098"
  local ctx=""
  local kv=""
  local api_key=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --host) host="${2:?missing host}"; shift 2 ;;
      --port) port="${2:?missing port}"; shift 2 ;;
      --ctx) ctx="${2:?missing ctx}"; shift 2 ;;
      --kv) kv="${2:?missing kv}"; shift 2 ;;
      --api-key) api_key="${2:?missing api-key}"; shift 2 ;;
      *) echo "Unknown option: $1" >&2; exit 1 ;;
    esac
  done

  if [[ -z "$api_key" && -n "${RADIANCE_API_KEY:-}" ]]; then
    api_key="$RADIANCE_API_KEY"
  fi

  local existing_pid
  existing_pid="$(read_pid)"
  if [[ -n "$existing_pid" ]] && is_alive "$existing_pid"; then
    echo "Empyrean is already running (PID $existing_pid). Run '$0 stop' first." >&2
    exit 1
  fi

  if [[ ! -x "$RADIANCE_BIN" ]]; then
    echo "Error: $RADIANCE_BIN not found or not executable." >&2
    exit 1
  fi

  local base_yaml=""
  local rad_path=""
  case "$target" in
    fleet|all|multi) base_yaml="$(fleet_yaml_path)" ;;
    gemma4|gemma4-e4b) base_yaml="$DEPLOY_DIR/gemma4-e4b-highctx.yaml" ;;
    qwen38|qwen3.8|qwen3.8-27b) base_yaml="$DEPLOY_DIR/qwen3.8-27b-highctx.yaml" ;;
    qwen4|qwen4-35b|qwen4-iq6r) base_yaml="$DEPLOY_DIR/qwen4-35b-iq6r-highctx.yaml" ;;
    qwen4-df2|df2|qwen4-dflash) base_yaml="$DEPLOY_DIR/qwen4-35b-iq6r-df2-highctx.yaml" ;;
    *.yaml|*.yml) base_yaml="$target" ;;
    *.rad) rad_path="$target" ;;
    *)
      if [[ -f "$RAD_DIR/$target.rad" ]]; then
        rad_path="$RAD_DIR/$target.rad"
      else
        echo "Unknown preset or file: $target" >&2
        exit 1
      fi
      ;;
  esac

  # Precedence: explicit --host beats the yaml's server.host, which beats the
  # conservative loopback default. Before this resolution the yaml key was dead
  # config — the render overwrote it with the CLI default every time, so an
  # operator editing host: in fleet.yaml was editing a lie.
  if [[ -z "$host" && -n "$base_yaml" && -f "$base_yaml" ]]; then
    host="$(sed -n 's/^  host:[[:space:]]*//p' "$base_yaml" | head -1 | tr -d '[:space:]')"
  fi
  : "${host:=127.0.0.1}"

  sync_tune_cache

  if [[ -n "$base_yaml" ]]; then
    if [[ ! -f "$base_yaml" ]]; then
      echo "Config file not found: $base_yaml" >&2
      exit 1
    fi
    render_preset_yaml "$base_yaml" "$RUNTIME_YAML" "$host" "$port" "$ctx" "$kv" "$api_key"
  else
    if [[ ! -f "$rad_path" ]]; then
      echo "Model file not found: $rad_path" >&2
      exit 1
    fi
    local name
    name="$(basename "$rad_path" .rad)"
    {
      echo "server:"
      echo "  host: $host"
      echo "  port: $port"
      [[ -n "$api_key" ]] && echo "  api-key-env: RADIANCE_API_KEY"
      echo "models:"
      echo "  $name:"
      echo "    model: $rad_path"
      echo "    max-model-len: ${ctx:-65536}"
      echo "    max-num-seqs: 1"
      echo "    kv-cache-dtype: ${kv:-i8}"
    } >"$RUNTIME_YAML"
  fi

  local display_desc="${host}:${port}"
  local ready_url=""
  if [[ "$host" == "0.0.0.0" || "$host" == "::" ]]; then
    local lan_ip
    lan_ip="$(detect_lan_ip)"
    display_desc="LAN http://${lan_ip}:${port}/v1 (all interfaces)"
    ready_url="http://${lan_ip}:${port}/v1"
  fi

  # --- Pre-flight: refuse to start blind -----------------------------------
  # 1) A zombie/untracked radiance holding VRAM is the classic cause of
  #    "start OOMs even though nothing is running".
  local stray_pids
  stray_pids="$(pgrep -f '(radiance|empyrean) .*--config' 2>/dev/null || true)"
  if [[ -n "$stray_pids" ]]; then
    echo "WARNING: untracked empyrean process(es) already running: $(echo $stray_pids | tr '\n' ' ')" >&2
    echo "         They hold GPU memory the new server will not get. Stop them first:" >&2
    echo "         kill $(echo $stray_pids | tr '\n' ' ')   (or: $0 stop --force)" >&2
  fi
  # 2) Show free VRAM up front; refuse when there is clearly nothing to allocate —
  #    but only after the release-lag window the gate function owns.
  if ! wait_for_vram_floor 1024 45; then
    exit 1
  fi
  # 3) Every model file referenced by the rendered config must actually exist.
  #    radiance --check does NOT verify this — without it, an unmounted drive
  #    means a cryptic death 30s into load instead of a clear error now.
  local missing_models=""
  local mline mpath
  while IFS= read -r mline; do
    mpath="${mline#*model: }"
    mpath="${mpath%%#*}"
    mpath="$(echo "$mpath" | xargs 2>/dev/null || true)"
    [[ -n "$mpath" && "$mpath" == /* && ! -f "$mpath" ]] || continue
    missing_models="${missing_models}  - $mpath\n"
  done < <(grep -E '^\s+model: ' "$RUNTIME_YAML" 2>/dev/null || true)
  if [[ -n "$missing_models" ]]; then
    echo "Error: model file(s) in the config do not exist:" >&2
    printf '%b' "$missing_models" >&2
    if [[ "$missing_models" == *"/mnt/"* || "$missing_models" == *"/media/"* ]]; then
      echo "       These paths are on removable drives — is the drive mounted?" >&2
    fi
    exit 1
  fi
  # 4) Validate the rendered config — and if radiance refuses it, say WHY.
  local check_out check_rc
  set +e
  if [[ -n "$api_key" ]]; then
    check_out="$(RADIANCE_API_KEY="$api_key" RADIANCE_HOME="$RADIANCE_HOME" "$RADIANCE_BIN" --config "$RUNTIME_YAML" --check 2>&1)"
  else
    check_out="$(env -u RADIANCE_API_KEY RADIANCE_HOME="$RADIANCE_HOME" "$RADIANCE_BIN" --config "$RUNTIME_YAML" --check 2>&1)"
  fi
  check_rc=$?
  set -e
  if [[ "$check_rc" -ne 0 ]]; then
    echo "Error: empyrean refused the config (--check failed, exit $check_rc):" >&2
    echo "$check_out" | tail -n 25 >&2
    echo "Config: $RUNTIME_YAML" >&2
    exit 1
  fi

  # rotate the previous run's log before overwriting it: a crash's evidence must
  # survive the restart, and the live log is otherwise unbounded within a run.
  # keeps one generation back — enough for postmortem without a disk leak.
  if [[ -f "$LOG_FILE" ]]; then
    rm -f "${LOG_FILE}.1"
    mv "$LOG_FILE" "${LOG_FILE}.1"
  fi

  # prefix-cache files hold conversation token ids (invertible with the model vocab).
  # the standard CACHEDIR.TAG marker tells backup tools (restic, borg, tar frontends)
  # to exclude the directory — the cheap honest mitigation against off-box exfiltration
  # of cached conversations via home-dir backups.
  if [[ -d "$STATE_DIR" && ! -f "$STATE_DIR/CACHEDIR.TAG" ]]; then
    printf 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag. See https://bford.info/cachedir/\n' > "$STATE_DIR/CACHEDIR.TAG" 2>/dev/null || true
  fi

  local api_key_set=0
  local fleet_src_env=()
  [[ -n "$base_yaml" ]] && fleet_src_env=("EMPYREAN_FLEET_SOURCE=$base_yaml")
  if [[ -n "$api_key" ]]; then
    api_key_set=1
    echo "Starting radiance ($target) on ${display_desc} (api-key-env: RADIANCE_API_KEY)..."
    RADIANCE_API_KEY="$api_key" RADIANCE_HOME="$RADIANCE_HOME" EMPYREAN_STATE_DIR="$STATE_DIR" "${fleet_src_env[@]}" nohup "$RADIANCE_BIN" --config "$RUNTIME_YAML" </dev/null 200>&- >"$LOG_FILE" 2>&1 &
  else
    echo "Starting empyrean ($target) on ${display_desc}..."
    env -u RADIANCE_API_KEY RADIANCE_HOME="$RADIANCE_HOME" EMPYREAN_STATE_DIR="$STATE_DIR" "${fleet_src_env[@]}" nohup "$RADIANCE_BIN" --config "$RUNTIME_YAML" </dev/null 200>&- >"$LOG_FILE" 2>&1 &
  fi
  local pid=$!
  echo "$pid" >"$PID_FILE"
  {
    printf 'host=%q\n' "$host"
    printf 'port=%q\n' "$port"
    printf 'target=%q\n' "$target"
    printf 'api_key_set=%q\n' "$api_key_set"
  } >"$META_FILE"

  local probe_host="$host"
  [[ "$probe_host" == "0.0.0.0" || "$probe_host" == "::" ]] && probe_host="127.0.0.1"
  local auth_args=()
  [[ -n "$api_key" ]] && auth_args=(-H "Authorization: Bearer $api_key")

  local ready=0
  for _ in $(seq 1 600); do
    # kill -0, not is_alive: this pid is a fresh direct child, so recycling cannot
    # apply, and the exe check races the nohup->radiance exec chain — in that window
    # /proc/pid/exe still reads as the intermediate binary and is_alive false-negatives,
    # which once declared a healthy server dead here and deleted its pid file.
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "Error: empyrean exited unexpectedly. Last log lines:" >&2
      tail -n 30 "$LOG_FILE" >&2 || true
      # Ownership files are generation-scoped: only remove them while they still name THIS
      # pid. A concurrent winner (or an operator recovery) must never lose its pid/meta to
      # this generation's failure path.
      if [[ "$(read_pid)" == "$pid" ]]; then
        rm -f "$PID_FILE" "$META_FILE"
      fi
      exit 1
    fi
    if curl -fsS --max-time 2 "${auth_args[@]}" "http://${probe_host}:${port}/v1/models" 2>/dev/null | grep -q '"id"'; then
      ready=1
      break
    fi
    sleep 0.5
  done

  if [[ "$ready" -eq 1 ]]; then
    if [[ -n "$ready_url" ]]; then
      echo "Ready: ${ready_url} (local: http://${probe_host}:${port}/v1, PID $pid)"
    else
      echo "Ready: http://${probe_host}:${port}/v1 (PID $pid)"
    fi
    curl -fsS "${auth_args[@]}" "http://${probe_host}:${port}/v1/models" || true
    echo ""
  else
    echo "Timed out waiting for /v1/models after 300s (still starting; check '$0 logs -f')." >&2
    echo "--- last log lines ---" >&2
    tail -n 15 "$LOG_FILE" >&2 2>/dev/null || true
    exit 1
  fi
}

cmd_reload() {
  local pid
  pid="$(read_pid)"
  if [[ -z "$pid" ]] || ! is_alive "$pid"; then
    echo "Empyrean is not running." >&2
    exit 1
  fi
  local host="127.0.0.1"
  local port="8098"
  local target=""
  local api_key_set="0"
  if [[ -f "$META_FILE" ]]; then
    # shellcheck disable=SC1090
    source "$META_FILE"
  fi
  local base_yaml=""
  case "$target" in
    fleet|all|multi) base_yaml="$(fleet_yaml_path)" ;;
    gemma4|gemma4-e4b) base_yaml="$DEPLOY_DIR/gemma4-e4b-highctx.yaml" ;;
    qwen38|qwen3.8|qwen3.8-27b) base_yaml="$DEPLOY_DIR/qwen3.8-27b-highctx.yaml" ;;
    qwen4|qwen4-35b|qwen4-iq6r) base_yaml="$DEPLOY_DIR/qwen4-35b-iq6r-highctx.yaml" ;;
    qwen4-df2|df2|qwen4-dflash) base_yaml="$DEPLOY_DIR/qwen4-35b-iq6r-df2-highctx.yaml" ;;
    *.yaml|*.yml) [[ -f "$target" ]] && base_yaml="$target" ;;
  esac
  if [[ -n "$base_yaml" && -f "$base_yaml" ]]; then
    render_preset_yaml "$base_yaml" "$RUNTIME_YAML" "$host" "$port" "" "" "${RADIANCE_API_KEY:-}"
    # a broken edit must never reach the live server — validate before pushing,
    # and surface the real error instead of swallowing it
    local check_out
    if ! check_out="$(RADIANCE_HOME="$RADIANCE_HOME" "$RADIANCE_BIN" --config "$RUNTIME_YAML" --check 2>&1)"; then
      echo "Config check failed — reload aborted, server still runs the previous config:" >&2
      echo "$check_out" | tail -15 >&2
      exit 1
    fi
  fi
  local probe_host="$host"
  [[ "$probe_host" == "0.0.0.0" || "$probe_host" == "::" ]] && probe_host="127.0.0.1"
  local auth_args=()
  [[ -n "${RADIANCE_API_KEY:-}" ]] && auth_args=(-H "Authorization: Bearer $RADIANCE_API_KEY")
  if curl -fsS -X POST "${auth_args[@]}" "http://${probe_host}:${port}/admin/reload" 2>/dev/null; then
    echo ""
  else
    kill -HUP "$pid"
    echo "Sent SIGHUP to PID $pid."
  fi
}

# Open the operator dashboard in a browser with the key handed over in the URL fragment.
# The fragment never reaches the server or the logs (browsers do not send it); the page
# moves it into localStorage and strips it from history. This is the no-pasting path.
cmd_dashboard() {
  local meta="/tmp/rx9060xt-radiance.meta"
  local host="127.0.0.1" port="8098"
  if [[ -f "$meta" ]]; then
    local mh mp
    mh=$(sed -n 's/^host=//p' "$meta" | head -1)
    mp=$(sed -n 's/^port=//p' "$meta" | head -1)
    [[ -n "$mh" ]] && host="$mh"
    [[ -n "$mp" ]] && port="$mp"
  fi
  [[ "$host" == "0.0.0.0" || "$host" == "::" ]] && host="127.0.0.1"
  local url="http://${host}:${port}/"
  if [[ -n "${RADIANCE_API_KEY:-}" ]]; then
    url="${url}#key=${RADIANCE_API_KEY}"
  else
    echo "note: no API key in environment — opening without the handoff" >&2
  fi
  echo "opening $url"
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 &
  else
    echo "xdg-open not found — paste the URL into a browser yourself" >&2
  fi
}

cmd="${1:-help}"
shift || true
case "$cmd" in
  help|-h|--help) usage ;;
  list) cmd_list ;;
  check) cmd_check "$@" ;;
  reload) cmd_reload "$@" ;;
  dashboard) cmd_dashboard "$@" ;;
  start) cmd_start "$@" ;;
  stop) cmd_stop "$@" ;;
  status) cmd_status ;;
  logs) cmd_logs "$@" ;;
  *) echo "Unknown command: $cmd" >&2; usage; exit 1 ;;
esac
