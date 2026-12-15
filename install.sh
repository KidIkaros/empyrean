#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
WRAPPER="${BIN_DIR}/radtui"

echo "Installing dependencies in ${REPO_DIR}..."
npm --prefix "$REPO_DIR" install

if command -v cargo >/dev/null 2>&1; then
  echo "Building native radcore (Vallum 0x0007 PQC tunnel + fast scanner)..."
  cargo build --release --manifest-path "${REPO_DIR}/radcore/Cargo.toml"
else
  echo "Note: 'cargo' not found — install Rust toolchain if you need native radcore Vallum PQC tunnel."
fi

mkdir -p "$BIN_DIR"
cat >"$WRAPPER" <<EOF
#!/usr/bin/env bash
exec node --no-warnings "${REPO_DIR}/src/index.ts" "\$@"
EOF
chmod +x "$WRAPPER"

echo ""
echo "Installed launcher at: ${WRAPPER}"
echo "Quick start:"
echo "  radtui doctor       # check GPU, Radiance, drives, Tailscale, OMH, and hf CLI"
echo "  radtui              # open interactive TUI"
echo "  radtui omh qwen38   # start Qwen 3.8 27B and launch OMH"
