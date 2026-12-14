#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${HOME}/.local/bin"
WRAPPER="${BIN_DIR}/radtui"

echo "Installing dependencies in ${REPO_DIR}..."
npm --prefix "$REPO_DIR" install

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
