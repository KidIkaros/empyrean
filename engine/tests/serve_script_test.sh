#!/usr/bin/env bash
# Behavior test for scripts/rx9060xt-serve.sh's VRAM floor gate — the function whose
# hard refusal started the 2026-12-19 restart cascade. Extracts the REAL function bytes
# from the production script and exercises them against a scripted vram_free_mib, so a
# regression in the gate logic fails here without touching a GPU or the fleet.
set -uo pipefail

REPO_ROOT="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
SERVE_SCRIPT="$REPO_ROOT/scripts/rx9060xt-serve.sh"
[[ -f "$SERVE_SCRIPT" ]] || { echo "serve script missing: $SERVE_SCRIPT" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# Pull the gate function out of the production script verbatim — the test pins what
# ships, not a copy of it.
sed -n '/^wait_for_vram_floor()/,/^}/p' "$SERVE_SCRIPT" > "$work/gate.sh"
grep -q 'wait_for_vram_floor' "$work/gate.sh" || { echo "gate function not extractable" >&2; exit 1; }

failures=0
say() { printf '%s\n' "$*"; }
check() { # check <name> <expected-in-output-or-empty> <not-in-output-or-empty> <outfile> <rc-want> <rc-got>
  local name="$1" want="$2" unwant="$3" out="$4" rc_want="$5" rc_got="$6"
  if [[ "$rc_got" -ne "$rc_want" ]]; then
    say "FAIL $name: rc=$rc_got want $rc_want"; failures=$((failures+1)); return
  fi
  if [[ -n "$want" ]] && ! grep -q "$want" "$out"; then
    say "FAIL $name: output missing '$want'"; failures=$((failures+1)); return
  fi
  if [[ -n "$unwant" ]] && grep -q "$unwant" "$out"; then
    say "FAIL $name: output unexpectedly contains '$unwant'"; failures=$((failures+1)); return
  fi
  say "ok   $name"
}

# The mock: each call consumes one line of the sequence file; when the sequence runs
# out the last value repeats, emulating a stable end state.
cat > "$work/mock.sh" <<'MOCK'
vram_free_mib() {
  local seq="$VRAM_SEQ_FILE"
  local first
  first="$(head -n1 "$seq" 2>/dev/null || true)"
  [[ -z "$first" ]] && return 1
  printf '%s\n' "$first"
  if [[ "$(wc -l < "$seq")" -gt 1 ]]; then
    tail -n +2 "$seq" > "$seq.next" && mv "$seq.next" "$seq"
  fi
  return 0
}
MOCK

run_case() { # run_case <name> <seq-lines> <floor> <timeout> <want-substr> <unwant-substr> <rc-want>
  local name="$1" seq="$2" floor="$3" timeout="$4" want="$5" unwant="$6" rc_want="$7"
  printf '%b\n' "$seq" > "$work/seq"
  export VRAM_SEQ_FILE="$work/seq"
  local out="$work/out.$name" rc=0
  (
    # shellcheck disable=SC1090
    . "$work/gate.sh"
    . "$work/mock.sh"
    wait_for_vram_floor "$floor" "$timeout"
  ) > "$out" 2>&1 || rc=$?
  check "$name" "$want" "$unwant" "$out" "$rc_want" "$rc"
}

# 1. plenty free: the common path must not wait at all
run_case plenty "15000 15900" 1024 45 "before load" "waiting" 0

# 2. the incident timeline: 638 MiB free at the moment of restart, release landing
#    one poll later — the gate must ride through it, not refuse
run_case incident "638 15900\n15203 15900" 1024 45 "dying generation" "genuinely full" 0

# 3. a genuinely full GPU stays full — the refusal survives, honestly worded
run_case full "500 15900" 1024 6 "genuinely full" "" 1

# 4. no sysfs truth at all: the gate has no opinion and stays out of the way
printf '' > "$work/seq"
export VRAM_SEQ_FILE="$work/seq"
out="$work/out.nosysfs"; rc=0
( . "$work/gate.sh"; . "$work/mock.sh"; wait_for_vram_floor 1024 6 ) > "$out" 2>&1 || rc=$?
check nosysfs "" "" "$out" 0 "$rc"

if [[ "$failures" -gt 0 ]]; then
  say "serve_script_test: $failures failure(s)"
  exit 1
fi
say "serve_script_test: all cases pass"
