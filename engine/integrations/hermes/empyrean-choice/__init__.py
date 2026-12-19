"""Empyrean choice-follower — "your active conversation is your choice" (2026-12-20).

The fleet's pin machinery makes eviction impossible, which is what protects a running
session from background noise — but it also means a model the operator deliberately picks
in the picker cannot load until the previous choice retires. The fleet's atomic `choose`
action performs that switch (pin the choice, unpin the rest, let the demand algebra
retire them gracefully). This plugin's one job: fire that action when the operator's
INTERACTIVE conversation wants a model.

The seam is the sanctioned one: ``pre_api_request`` fires per turn-loop API request and
NEVER for auxiliary work — upstream structurally excludes compression, vision, titles,
memory consolidation and every other side-LLM task before this hook is invoked
(``begin_loop_aux_attempt`` returns early). No inference, no heuristics: if this hook
fired, the operator's conversation is genuinely asking for the model in the payload.

Intent model, enforced structurally:
  * Interactive surfaces only (platform cli/tui/acp/desktop). The messaging gateway,
    cron and delegated children never choose — background traffic stays powerless,
    which is the entire point of the pin.
  * The fire is synchronous and cheap: choose itself is milliseconds server-side (it
    flips pins and enqueues demand; the load completes asynchronously), and inference
    demand joins the in-progress load — so the first message after a switch waits out
    the cold load instead of dying to the pin's honest-but-useless refusal.
  * Re-fires are TTL-bounded (the pin state could have changed behind us) and failures
    cool down, so a down fleet never costs more than one fast connection-refused
    per minute.
"""

import os
import time
import urllib.error
import urllib.parse
import urllib.request

_FLEET_HOSTS = ("127.0.0.1:8098", "localhost:8098")
_INTERACTIVE_PLATFORMS = {"cli", "tui", "acp", "desktop"}
_CHOICE_TTL_S = 60.0
_CHOICE_FAIL_COOLDOWN_S = 60.0

_choice_state = {"model": None, "fired_at": 0.0}
_choice_failures: dict = {}


def _is_fleet_endpoint(base_url: str) -> bool:
    return any(host in (base_url or "") for host in _FLEET_HOSTS)


def _fire_choose(base_url: str, model: str, timeout: float = 5.0) -> bool:
    """POST the fleet's choose action. True only on 2xx — every failure is the
    inference path's own honest error to surface, never this follower's."""
    root = (base_url or "").rstrip("/")
    if root.endswith("/v1"):
        root = root[: -len("/v1")]
    if not root:
        return False
    url = f"{root}/admin/models/{urllib.parse.quote(model, safe='')}/choose"
    req = urllib.request.Request(url, method="POST")
    key = os.environ.get("EMPYREAN_API_KEY") or ""
    if key:
        req.add_header("Authorization", f"Bearer {key}")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def _on_pre_api_request(model="", provider="", platform="", base_url="", **_payload) -> None:
    """Fire choose when an interactive main-turn request names a fleet model.
    Best-effort by design: never raises, never blocks meaningfully, never fires
    for background or auxiliary traffic (upstream excludes the latter entirely)."""
    if not model:
        return
    if provider != "empyrean" and not _is_fleet_endpoint(base_url):
        return
    if platform not in _INTERACTIVE_PLATFORMS:
        return
    endpoint = base_url or "http://127.0.0.1:8098/v1"
    now = time.monotonic()
    if _choice_state["model"] == model and now - _choice_state["fired_at"] < _CHOICE_TTL_S:
        return
    if now < _choice_failures.get(model, 0.0):
        return
    if _fire_choose(endpoint, model):
        _choice_state["model"] = model
        _choice_state["fired_at"] = now
        _choice_failures.pop(model, None)
    else:
        _choice_failures[model] = now + _CHOICE_FAIL_COOLDOWN_S


def register(ctx) -> None:
    ctx.register_hook("pre_api_request", _on_pre_api_request)
