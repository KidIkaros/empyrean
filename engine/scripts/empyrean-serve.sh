#!/usr/bin/env bash
# empyrean-serve.sh — Portable launcher for the Empyrean fleet server.
# Zero hardcoded hostnames, usernames, or USB mount paths.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENGINE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

resolve_bin() {
  if [[ -n "${EMPYREAN_BIN:-}" && -x "$EMPYREAN_BIN" ]]; then
    printf '%s' "$EMPYREAN_BIN"
  elif [[ -x "$ENGINE_ROOT/build/bin/empyrean" ]]; then
    printf '%s' "$ENGINE_ROOT/build/bin/empyrean"
  elif [[ -x "$ENGINE_ROOT/build/bin/radiance" ]]; then
    printf '%s' "$ENGINE_ROOT/build/bin/radiance"
  elif command -v empyrean >/dev/null 2>&1; then
    command -v empyrean
  else
    printf '%s' "$ENGINE_ROOT/build/bin/empyrean"
  fi
}

EMPYREAN_BIN="$(resolve_bin)"
export EMPYREAN_HOME="${EMPYREAN_HOME:-${RADIANCE_HOME:-$ENGINE_ROOT/build/radiance_home}}"
export RADIANCE_HOME="$EMPYREAN_HOME"
export EMPYREAN_MODELS_DIR="${EMPYREAN_MODELS_DIR:-${RADIANCE_RAD_DIR:-$HOME/models/radiance-rad}}"
export RADIANCE_RAD_DIR="$EMPYREAN_MODELS_DIR"
export EMPYREAN_STATE_DIR="${EMPYREAN_STATE_DIR:-${RADIANCE_STATE_DIR:-$HOME/.cache/empyrean}}"
export RADIANCE_STATE_DIR="$EMPYREAN_STATE_DIR"

FLEET_YAML="${EMPYREAN_FLEET_YAML:-$HOME/.config/empyrean/fleet.yaml}"
if [[ ! -f "$FLEET_YAML" && -f "$ENGINE_ROOT/deploy/examples/fleet.example.yaml" ]]; then
  FLEET_YAML="$ENGINE_ROOT/deploy/examples/fleet.example.yaml"
fi

RUN_DIR="${XDG_RUNTIME_DIR:-/tmp}"
PID_FILE="$RUN_DIR/empyrean-fleet.pid"
LOG_FILE="$RUN_DIR/empyrean-fleet.log"
RUNTIME_YAML="$RUN_DIR/empyrean-fleet-active.yaml"

PORT="${EMPYREAN_PORT:-}"
HOST="${EMPYREAN_HOST:-}"

# The engine takes only `--config FILE`: host/port live in the YAML's server: block.
# --host/--port (or EMPYREAN_HOST/EMPYREAN_PORT) therefore render a runtime copy with
# those values; absent overrides, the file's own server: values win.
yaml_server_value() {
  # $1 = key (host|port), $2 = file — first `  key:` under the top-level server: block
  awk -v key="$1" '
    /^server:[[:space:]]*$/ { in_srv=1; next }
    in_srv && /^[^[:space:]#]/ { in_srv=0 }
    in_srv && $0 ~ "^  " key ":" {
      sub("^  " key ":[[:space:]]*", ""); gsub(/[[:space:]#].*$/, ""); print; exit
    }' "$2" 2>/dev/null | head -1
}

render_runtime_yaml() {
  # Writes $FLEET_YAML with server.host/server.port set to $HOST/$PORT into
  # $RUNTIME_YAML. python3 does the line surgery so comments and quoting survive.
  HOST="$HOST" PORT="$PORT" SRC="$FLEET_YAML" DST="$RUNTIME_YAML" python3 - <<'PY'
import os, sys
src, dst = os.environ["SRC"], os.environ["DST"]
host, port = os.environ.get("HOST", ""), os.environ.get("PORT", "")
lines = open(src, encoding="utf-8").read().splitlines()
out, in_srv, saw_host, saw_port = [], False, False, False
i = 0
while i < len(lines):
    line = lines[i]
    if line.startswith("server:"):
        in_srv = True
        out.append(line)
        i += 1
        # copy the block, rewriting host:/port: in place
        while i < len(lines) and (lines[i].startswith(" ") or lines[i].strip() == "" or lines[i].lstrip().startswith("#")):
            s = lines[i].strip()
            if s.startswith("host:") and host:
                out.append(f"  host: {host}"); saw_host = True; i += 1; continue
            if s.startswith("port:") and port:
                out.append(f"  port: {port}"); saw_port = True; i += 1; continue
            out.append(lines[i]); i += 1
        if host and not saw_host: out.append(f"  host: {host}")
        if port and not saw_port: out.append(f"  port: {port}")
        in_srv = False
        continue
    out.append(line)
    i += 1
if not any(l.startswith("server:") for l in out):
    block = ["server:"]
    if host: block.append(f"  host: {host}")
    if port: block.append(f"  port: {port}")
    out = block + [""] + out
open(dst, "w", encoding="utf-8").write("\n".join(out) + "\n")
PY
}

is_running() {
  [[ -f "$PID_FILE" ]] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

usage() {
  cat <<'EOF'
empyrean-serve.sh — Portable Empyrean fleet server runner

Usage:
  empyrean-serve.sh start [--host ADDR] [--port N] [--config PATH]
  empyrean-serve.sh stop [--force]
  empyrean-serve.sh restart [--host ADDR] [--port N] [--config PATH]
  empyrean-serve.sh status
  empyrean-serve.sh reload
  empyrean-serve.sh check [--config PATH]
  empyrean-serve.sh logs [-f]
EOF
}

CMD="${1:-status}"
shift || true

FORCE=0
FOLLOW=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --config) FLEET_YAML="$2"; shift 2 ;;
    --force) FORCE=1; shift ;;
    -f|--follow) FOLLOW=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) shift ;;
  esac
done

# status/reload need the port even when no start-time overrides were given:
# the file's own server: values win, 8098 is the last resort.
if [[ -z "$PORT" && -f "$FLEET_YAML" ]]; then
  PORT="$(yaml_server_value port "$FLEET_YAML")"
fi
: "${PORT:=8098}"

case "$CMD" in
  start)
    if is_running; then
      echo "Empyrean fleet is already running (PID $(cat "$PID_FILE"))."
      exit 0
    fi
    if [[ ! -x "$EMPYREAN_BIN" ]]; then
      echo "ERROR: engine binary not found at $EMPYREAN_BIN" >&2
      echo "Build it first or run ./install.sh." >&2
      exit 1
    fi
    if [[ ! -f "$FLEET_YAML" ]]; then
      echo "ERROR: fleet config not found at $FLEET_YAML" >&2
      echo "Copy engine/deploy/examples/fleet.example.yaml to ~/.config/empyrean/fleet.yaml or run ./install.sh." >&2
      exit 1
    fi
    mkdir -p "$EMPYREAN_STATE_DIR" "$EMPYREAN_MODELS_DIR" "$(dirname "$PID_FILE")"
    # Resolve effective bind: explicit flag/env wins, else the file's own server: values.
    : "${HOST:=$(yaml_server_value host "$FLEET_YAML")}"
    : "${HOST:=127.0.0.1}"
    render_runtime_yaml
    echo "Starting Empyrean fleet ($FLEET_YAML → $RUNTIME_YAML) on $HOST:$PORT ..."
    nohup "$EMPYREAN_BIN" --config "$RUNTIME_YAML" >>"$LOG_FILE" 2>&1 &
    PID=$!
    echo "$PID" > "$PID_FILE"
    for _ in $(seq 1 30); do
      if ! kill -0 "$PID" 2>/dev/null; then
        echo "ERROR: Empyrean exited during startup. Recent log:" >&2
        tail -n 30 "$LOG_FILE" >&2 || true
        rm -f "$PID_FILE"
        exit 1
      fi
      if curl -sf "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
        echo "Empyrean fleet ready (PID $PID) — http://127.0.0.1:$PORT"
        exit 0
      fi
      sleep 1
    done
    echo "Empyrean started (PID $PID); still initializing — check logs: $LOG_FILE"
    ;;
  stop)
    if ! is_running; then
      rm -f "$PID_FILE"
      echo "Empyrean fleet is not running."
      exit 0
    fi
    PID="$(cat "$PID_FILE")"
    if [[ "$FORCE" -eq 1 ]]; then
      kill -9 "$PID" 2>/dev/null || true
    else
      kill -TERM "$PID" 2>/dev/null || true
      for _ in $(seq 1 30); do
        kill -0 "$PID" 2>/dev/null || break
        sleep 0.5
      done
      if kill -0 "$PID" 2>/dev/null; then
        kill -9 "$PID" 2>/dev/null || true
      fi
    fi
    rm -f "$PID_FILE"
    echo "Empyrean fleet stopped."
    ;;
  restart)
    "$0" stop
    rargs=()
    [[ -n "$HOST" ]] && rargs+=(--host "$HOST")
    [[ -n "$PORT" ]] && rargs+=(--port "$PORT")
    "$0" start "${rargs[@]}" --config "$FLEET_YAML"
    ;;
  status)
    if is_running; then
      echo "RUNNING (PID $(cat "$PID_FILE")) — config: $FLEET_YAML"
      curl -sf "http://127.0.0.1:$PORT/health" || true
      echo
    else
      echo "STOPPED — config: $FLEET_YAML"
      exit 1
    fi
    ;;
  reload)
    curl -sf -X POST "http://127.0.0.1:$PORT/admin/reload" && echo
    ;;
  check)
    if [[ ! -x "$EMPYREAN_BIN" ]]; then
      echo "ERROR: engine binary not found at $EMPYREAN_BIN" >&2
      exit 1
    fi
    # Check what will actually run: the rendered runtime copy when overrides apply.
    if [[ -n "$HOST" || -n "$PORT" ]]; then
      : "${HOST:=$(yaml_server_value host "$FLEET_YAML")}"
      : "${PORT:=$(yaml_server_value port "$FLEET_YAML")}"
      : "${HOST:=0.0.0.0}" "${PORT:=8098}"
      render_runtime_yaml
      "$EMPYREAN_BIN" --config "$RUNTIME_YAML" --check
    else
      "$EMPYREAN_BIN" --config "$FLEET_YAML" --check
    fi
    ;;
  logs)
    if [[ ! -f "$LOG_FILE" ]]; then
      echo "No log file at $LOG_FILE yet."
      exit 0
    fi
    if [[ "$FOLLOW" -eq 1 ]]; then
      exec tail -n 100 -f "$LOG_FILE"
    else
      tail -n 100 "$LOG_FILE"
    fi
    ;;
  *)
    usage
    exit 1
    ;;
esac
