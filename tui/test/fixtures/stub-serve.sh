#!/usr/bin/env bash
# Test-double for rx9060xt-serve.sh. Never touches a real server: records every invocation
# one-per-line in RADTUI_STUB_LOG (default /tmp/radtui-stub-serve.log) so tests can assert
# exactly what the control plane would have done, and exits 0 with plausible chatter so
# output-driven UI flows proceed. `reload` fails when RADTUI_STUB_RELOAD_FAILS=1 so the
# honest-error paths can be exercised.
log="${RADTUI_STUB_LOG:-/tmp/radtui-stub-serve.log}"
echo "serve $*" >> "$log"
case "${1:-}" in
  start)
    echo "Starting radiance (stub) on 127.0.0.1:8098..."
    echo "Ready: http://127.0.0.1:8098/v1 (PID 424242)"
    ;;
  stop)
    echo "Stopping radiance (stub)..."
    echo "Stopped."
    ;;
  reload)
    if [[ "${RADTUI_STUB_RELOAD_FAILS:-0}" == "1" ]]; then
      echo "Radiance is not running." >&2
      exit 1
    fi
    echo "reloaded"
    ;;
esac
exit 0
