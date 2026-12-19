#!/bin/sh
# Mutation-test scope for fleetkeys.ts: the suites that pin the client's behavior —
# its contract tests and the keyring UI integration tests — with the full isolation
# environment. Never the real fleet.
export RADTUI_SYSTEMCTL=$(pwd)/test/fixtures/stub-systemctl
export RADTUI_SERVE_SCRIPT=$(pwd)/test/fixtures/stub-serve.sh
export RADTUI_AUTOTUNE_BIN=$(pwd)/test/fixtures/stub-rad-autotune
export RADTUI_PID_FILE=/tmp/radtui-test-isolation/none.pid
export RADTUI_META_FILE=/tmp/radtui-test-isolation/none.meta
export RADTUI_FLEET_ENV_FILE=/tmp/radtui-test-isolation/none.env
export RADTUI_EMPYREAN_FLEET_ENV_FILE=/tmp/radtui-test-isolation/none.env
export RADTUI_RADIANCE_LOG=/tmp/radtui-test-isolation/none.log
exec node --no-warnings --test test/fleetkeys.test.ts test/keyring-ui.test.ts
