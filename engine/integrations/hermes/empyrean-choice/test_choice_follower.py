"""Behavioral pins for the empyrean choice-follower. Stdlib only — run directly:
    python3 test_choice_follower.py
The stub fleet is a real HTTP server on an ephemeral port; notifications are captured
through a subprocess.Popen patch, never sent. Nothing here may touch the production
fleet — the hook is pointed at provider='empyrean' with the stub's own base_url.
"""
import json
import os
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import __init__ as follower  # noqa: E402


class StubFleet:
    """A minimal honest fleet: /admin/fleet serves a controllable projection and
    /admin/models/<id>/choose records the choice. State transitions are scripted by
    the test."""

    def __init__(self, models):
        self.models = {m: "cold" for m in models}
        self.chosen = []
        self._lock = threading.Lock()

        self.pinned = None
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.path == "/admin/fleet" and getattr(outer, "fleet_broken", False):
                    self.send_response(500)
                    self.end_headers()
                    return
                if self.path == "/admin/fleet":
                    with outer._lock:
                        body = {
                            "version": "test",
                            "models": [
                                {"id": mid, "state": st, "in_flight": 0, "waiting": 0, "pinned": mid == outer.pinned}
                                for mid, st in outer.models.items()
                            ],
                        }
                    payload = json.dumps(body).encode()
                    self.send_response(200)
                    self.send_header("content-type", "application/json")
                    self.send_header("content-length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self):
                if self.path.startswith("/admin/models/") and self.path.endswith("/choose"):
                    mid = self.path[len("/admin/models/") : -len("/choose")]
                    with outer._lock:
                        outer.chosen.append(mid)
                    self.send_response(202)
                    self.send_header("content-length", "2")
                    self.end_headers()
                    self.wfile.write(b"{}")
                    return
                self.send_response(404)
                self.end_headers()

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def base_url(self):
        return f"http://127.0.0.1:{self.port}/v1"

    def set_state(self, model, state):
        with self._lock:
            self.models[model] = state

    def close(self):
        self.server.shutdown()
        self.server.server_close()


class NotifyCapture:
    """Patch subprocess.Popen so notify-send invocations are recorded, never run."""

    def __init__(self):
        self.calls = []

    def __enter__(self):
        def fake_popen(args, **kwargs):
            self.calls.append(list(args))
            return mock.MagicMock()

        self._patcher = mock.patch.object(follower.subprocess, "Popen", side_effect=fake_popen)
        self._patcher.start()
        return self

    def __exit__(self, *exc):
        self._patcher.stop()

    def summaries(self):
        return [c[5] for c in self.calls if len(c) >= 7 and c[0] == "notify-send"]

    def bodies(self):
        return [c[6] for c in self.calls if len(c) >= 7 and c[0] == "notify-send"]


def reset_follower_state():
    follower._choice_state["model"] = None
    follower._choice_state["fired_at"] = 0.0
    follower._choice_failures.clear()
    follower._watchers.clear()


class DesktopEnvMixin:
    def setUp(self):
        reset_follower_state()
        self._env = mock.patch.dict(
            os.environ,
            {"DBUS_SESSION_BUS_ADDRESS": "unix:path=/tmp/test-bus", "EMPYREAN_CHOICE_NOTIFY": "1"},
        )
        self._env.start()
        # Isolation is load-bearing: without this patch the choose-path tests spawn REAL
        # notify-send processes on the operator's desktop. Visibility tests layer their
        # recording NotifyCapture on top of this null patch — innermost wins.
        self._popen_null = mock.patch.object(follower.subprocess, "Popen", return_value=mock.MagicMock())
        self._popen_null.start()

    def tearDown(self):
        self._popen_null.stop()
        self._env.stop()
        reset_follower_state()


class ModelStateParsing(unittest.TestCase):
    def test_reads_the_named_model_state(self):
        body = {"models": [{"id": "a", "state": "resident"}, {"id": "b", "state": "loading"}]}
        self.assertEqual(follower._model_state(body, "b"), "loading")
        self.assertEqual(follower._model_state(body, "a"), "resident")

    def test_unknown_model_is_none_not_guessed(self):
        self.assertIsNone(follower._model_state({"models": [{"id": "a", "state": "cold"}]}, "zz"))
        self.assertIsNone(follower._model_state(None, "a"))
        self.assertIsNone(follower._model_state({}, "a"))
        self.assertIsNone(follower._model_state({"models": "corrupt"}, "a"))


class ChooseBehavior(DesktopEnvMixin, unittest.TestCase):
    def test_interactive_request_fires_choose_with_canonical_id(self):
        fleet = StubFleet(["qwen4-35b-a3b-disciplined-i4r"])
        try:
            follower._on_pre_api_request(
                model="qwen4-35b-a3b-disciplined-i4r",
                provider="empyrean",
                platform="cli",
                base_url=fleet.base_url,
            )
            self.assertEqual(fleet.chosen, ["qwen4-35b-a3b-disciplined-i4r"])
        finally:
            fleet.close()

    def test_background_platforms_never_fire(self):
        fleet = StubFleet(["m"])
        try:
            for platform in ("telegram", "cron", "slack", ""):
                follower._on_pre_api_request(model="m", provider="empyrean", platform=platform, base_url=fleet.base_url)
            self.assertEqual(fleet.chosen, [])
        finally:
            fleet.close()

    def test_ttl_suppresses_refire_within_a_minute(self):
        fleet = StubFleet(["m"])
        try:
            for _ in range(3):
                follower._on_pre_api_request(model="m", provider="empyrean", platform="cli", base_url=fleet.base_url)
            self.assertEqual(len(fleet.chosen), 1)
        finally:
            fleet.close()


class ColdLoadVisibility(DesktopEnvMixin, unittest.TestCase):
    def test_already_resident_is_silent(self):
        fleet = StubFleet(["m"])
        fleet.set_state("m", "resident")
        try:
            with NotifyCapture() as cap:
                follower._after_choose_visibility(fleet.base_url, "m")
                self.assertEqual(cap.calls, [])
        finally:
            fleet.close()

    def test_cold_model_notifies_loading_and_spawns_watcher(self):
        fleet = StubFleet(["m"])
        try:
            with NotifyCapture() as cap:
                follower._after_choose_visibility(fleet.base_url, "m")
                bodies = cap.bodies()
                self.assertTrue(any("loading" in b and "m" in b for b in bodies), f"got {bodies}")
                self.assertIn("m", follower._watchers)
        finally:
            fleet.close()
            follower._watchers.pop("m", None)

    def test_watcher_reports_warm_when_the_load_completes(self):
        fleet = StubFleet(["m"])
        try:
            with mock.patch.object(follower, "_WATCH_POLL_S", 0.05):
                with NotifyCapture() as cap:
                    follower._after_choose_visibility(fleet.base_url, "m")
                    fleet.set_state("m", "loading")
                    time.sleep(0.1)
                    fleet.set_state("m", "resident")
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline and not any("warm" in b for b in cap.bodies()):
                        time.sleep(0.05)
                    self.assertTrue(any("warm" in b for b in cap.bodies()), f"got {cap.bodies()}")
        finally:
            fleet.close()

    def test_watcher_reports_the_coin_flip_failure_with_its_remedy(self):
        fleet = StubFleet(["m"])
        try:
            with mock.patch.object(follower, "_WATCH_POLL_S", 0.05):
                with NotifyCapture() as cap:
                    follower._after_choose_visibility(fleet.base_url, "m")
                    time.sleep(0.1)
                    fleet.set_state("m", "failed")
                    deadline = time.monotonic() + 3.0
                    while time.monotonic() < deadline and not any("coin flip" in b for b in cap.bodies()):
                        time.sleep(0.05)
                    failure_bodies = [b for b in cap.bodies() if "coin flip" in b]
                    self.assertTrue(failure_bodies, f"got {cap.bodies()}")
                    self.assertIn("close heavy desktop apps", failure_bodies[0])
        finally:
            fleet.close()

    def test_opt_out_env_silences_everything(self):
        fleet = StubFleet(["m"])
        try:
            with mock.patch.dict(os.environ, {"EMPYREAN_CHOICE_NOTIFY": "0"}):
                with NotifyCapture() as cap:
                    follower._after_choose_visibility(fleet.base_url, "m")
                    self.assertEqual(cap.calls, [])
        finally:
            fleet.close()
            follower._watchers.pop("m", None)

    def test_headless_session_skips_automatically(self):
        fleet = StubFleet(["m"])
        try:
            with mock.patch.dict(os.environ, {}, clear=False) as env:
                for key in ("DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS"):
                    env.pop(key, None)
                with NotifyCapture() as cap:
                    follower._after_choose_visibility(fleet.base_url, "m")
                    self.assertEqual(cap.calls, [])
        finally:
            fleet.close()
            follower._watchers.pop("m", None)

    def test_unreachable_fleet_is_silent_and_never_raises(self):
        with NotifyCapture() as cap:
            follower._after_choose_visibility("http://127.0.0.1:1/v1", "m")
            self.assertEqual(cap.calls, [])


class ChoiceContention(DesktopEnvMixin, unittest.TestCase):
    def test_moving_the_pin_notifies_the_override(self):
        fleet = StubFleet(["disciplined-x", "inkling-y"])
        fleet.pinned = "inkling-y"  # the operator's dashboard pick
        fleet.set_state("inkling-y", "resident")
        try:
            with NotifyCapture() as cap:
                follower._on_pre_api_request(
                    model="disciplined-x", provider="empyrean", platform="cli", base_url=fleet.base_url
                )
                summaries = cap.summaries()
                self.assertIn("Empyrean choice moved", summaries)
                bodies = cap.bodies()
                override = [b for b in bodies if "inkling-y" in b and "disciplined-x" in b]
                self.assertTrue(override, f"the override must name both models: {bodies}")
                self.assertIn("dashboard", override[0])
        finally:
            fleet.close()

    def test_pin_already_on_the_wanted_model_is_silent(self):
        fleet = StubFleet(["disciplined-x"])
        fleet.pinned = "disciplined-x"
        fleet.set_state("disciplined-x", "resident")
        try:
            with NotifyCapture() as cap:
                follower._on_pre_api_request(
                    model="disciplined-x", provider="empyrean", platform="cli", base_url=fleet.base_url
                )
                self.assertNotIn("Empyrean choice moved", cap.summaries())
        finally:
            fleet.close()

    def test_no_pin_means_no_contention(self):
        fleet = StubFleet(["disciplined-x"])
        fleet.set_state("disciplined-x", "resident")
        try:
            with NotifyCapture() as cap:
                follower._on_pre_api_request(
                    model="disciplined-x", provider="empyrean", platform="cli", base_url=fleet.base_url
                )
                self.assertNotIn("Empyrean choice moved", cap.summaries())
        finally:
            fleet.close()

    def test_broken_projection_never_blocks_the_fire(self):
        fleet = StubFleet(["m"])
        fleet.fleet_broken = True  # projection 500s, choose endpoint still healthy
        try:
            with NotifyCapture() as cap:
                follower._on_pre_api_request(model="m", provider="empyrean", platform="cli", base_url=fleet.base_url)
                self.assertEqual(fleet.chosen, ["m"], "inference is never the price of visibility")
                self.assertNotIn("Empyrean choice moved", cap.summaries())
        finally:
            fleet.close()


if __name__ == "__main__":
    unittest.main(verbosity=2)
