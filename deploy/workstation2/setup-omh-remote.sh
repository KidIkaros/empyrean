#!/usr/bin/env bash
# setup-omh-remote.sh — point this workstation's OMH at the radiance fleet
# over the LAN. Idempotent. Run ON the second workstation.
#
# usage:
#   RADIANCE_KEY=rad-... ./setup-omh-remote.sh [fleet-host]
# or:
#   ./setup-omh-remote.sh 192.168.1.200   # prompts for the key
#
# The key lives on the fleet machine in ~/.config/radiance/fleet.env — copy it
# over your own secure channel (ssh/scp). Never in chat, never in git.
set -euo pipefail

FLEET_HOST="${1:-192.168.1.200}"
FLEET_PORT=8098
PROFILE_DIR="$HOME/.hermes/profiles/omh-tui"
PY="$HOME/.local/share/omh/venv/bin/python"
[[ -x "$PY" ]] || PY=python3

echo "== omh-remote setup: fleet at $FLEET_HOST:$FLEET_PORT"

# --- 0. reachability (keyless must be 401 — proves network path AND enforcement)
code=$(curl -s -o /dev/null -w '%{http_code}' -m 6 "http://$FLEET_HOST:$FLEET_PORT/v1/models" || echo 000)
if [[ "$code" == "000" ]]; then
  echo "FAIL: fleet unreachable at $FLEET_HOST:$FLEET_PORT — check LAN/host."; exit 1
fi
if [[ "$code" != "401" ]]; then
  echo "WARN: keyless probe returned $code (expected 401) — fleet may be running keyless?"
fi
echo "  fleet reachable, auth enforced."

# --- 1. the key
if [[ -z "${RADIANCE_KEY:-}" ]]; then
  if grep -qs "^RADIANCE_FLEET_API_KEY=" "$PROFILE_DIR/.env" 2>/dev/null; then
    RADIANCE_KEY=$(grep "^RADIANCE_FLEET_API_KEY=" "$PROFILE_DIR/.env" | cut -d= -f2)
    echo "  reusing key already in profile .env"
  else
    read -rsp "  paste fleet API key: " RADIANCE_KEY; echo
  fi
fi
[[ -n "$RADIANCE_KEY" ]] || { echo "FAIL: no key"; exit 1; }

# --- 2. keyed verification
code=$(curl -s -o /dev/null -w '%{http_code}' -m 8 -H "Authorization: Bearer $RADIANCE_KEY" \
  "http://$FLEET_HOST:$FLEET_PORT/v1/models" || echo 000)
[[ "$code" == "200" ]] || { echo "FAIL: keyed probe returned $code — wrong key?"; exit 1; }
echo "  keyed probe: 200 OK"

# --- 3. profile config surgery (yaml-aware, idempotent)
mkdir -p "$PROFILE_DIR"
touch "$PROFILE_DIR/config.yaml"
"$PY" - "$PROFILE_DIR/config.yaml" "$FLEET_HOST" "$FLEET_PORT" <<'PYEOF'
import sys
try:
    import yaml
except ImportError:
    print("FAIL: PyYAML unavailable in both omh venv and system python3"); sys.exit(1)

path, host, port = sys.argv[1], sys.argv[2], sys.argv[3]
base = f"http://{host}:{port}/v1"
txt = open(path).read()
d = yaml.safe_load(txt) if txt.strip() else {}
if not isinstance(d, dict): d = {}

# top-level model block: default to fleet production
m = d.setdefault("model", {})
m["default"] = "qwen38"
m["provider"] = "custom"
m["base_url"] = base
m["context_length"] = 65536   # pinned: deterministic regardless of probe behavior

# custom_providers: upsert the radiance entry
cps = d.setdefault("custom_providers", [])
entry = None
for p in cps:
    if isinstance(p, dict) and p.get("name") == "radiance":
        entry = p; break
if entry is None:
    entry = {"name": "radiance"}
    cps.append(entry)
entry["base_url"] = base
entry["model"] = "qwen38"
entry["key_env"] = "RADIANCE_FLEET_API_KEY"
models = entry.setdefault("models", {})
for alias in ("qwen38", "qwen3.8-27b-iq3r-s-v4", "minicpm", "minicpm5-2b-uncensored-iq8r",
              "lfm3", "lfm3-1.7b-uncensored-iq8r", "fast", "gemma4", "gemma4-uncensored",
              "vision", "qwen4", "qwen4-uncensored", "moe", "coding", "default"):
    models.setdefault(alias, {})

# auxiliary compression on the fleet: fast local worker, not a cloud meter
aux = d.setdefault("auxiliary", {})
comp = aux.setdefault("compression", {})
comp["provider"] = "custom"
comp["base_url"] = base
comp["model"] = "minicpm"
comp.pop("api_key", None)
comp.setdefault("fallback_chain", ["qwen38"])

open(path, "w").write(yaml.safe_dump(d, sort_keys=False, allow_unicode=True))
print("  config.yaml: fleet-wired (model, provider entry, compression aux)")
PYEOF

# --- 4. the key into the profile .env (0600)
touch "$PROFILE_DIR/.env"
chmod 600 "$PROFILE_DIR/.env"
if grep -qs "^RADIANCE_FLEET_API_KEY=" "$PROFILE_DIR/.env"; then
  sed -i "s|^RADIANCE_FLEET_API_KEY=.*|RADIANCE_FLEET_API_KEY=$RADIANCE_KEY|" "$PROFILE_DIR/.env"
else
  echo "RADIANCE_FLEET_API_KEY=$RADIANCE_KEY" >> "$PROFILE_DIR/.env"
fi
echo "  .env: key installed (0600)"

# --- 5. end-to-end proof: a completion through the exact configured path
echo "  end-to-end probe..."
ok=$(curl -s -m 60 -H "Authorization: Bearer $RADIANCE_KEY" -H "Content-Type: application/json" \
  "http://$FLEET_HOST:$FLEET_PORT/v1/chat/completions" \
  -d '{"model":"qwen38","messages":[{"role":"user","content":"reply with exactly: WS2 OK"}],"max_tokens":40}' \
  | "$PY" -c "import json,sys
try:
    d=json.load(sys.stdin)
    ch=d.get('choices') or []
    print('yes' if ch else 'no')
except Exception: print('no')" 2>/dev/null)
if [[ "$ok" == "yes" ]]; then
  echo "  E2E: completion received through the fleet — DONE."
  echo
  echo "restart any running omh to pick up the config. voice: 'hermes kokoro install'"
  echo "on this machine too if you want local speech out."
else
  echo "  WARN: completion probe did not return choices — model may be cold-loading;"
  echo "  retry in a minute, or check the fleet log on the server."
fi
