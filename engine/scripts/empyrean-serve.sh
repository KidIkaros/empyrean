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

PORT="${EMPYREAN_PORT:-8098}"
HOST="${EMPYREAN_HOST:-0.0.0.0}"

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
    echo "Starting Empyrean fleet ($FLEET_YAML) on $HOST:$PORT ..."
    nohup "$EMPYREAN_BIN" serve --config "$FLEET_YAML" --host "$HOST" --port "$PORT" >>"$LOG_FILE" 2>&1 &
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
    "$0" start --host "$HOST" --port "$PORT" --config "$FLEET_YAML"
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
    "$EMPYREAN_BIN" serve --config "$FLEET_YAML" --check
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
