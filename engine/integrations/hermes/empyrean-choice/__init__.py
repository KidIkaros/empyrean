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

Cold-load visibility (added 2026-12-20): that first wait is silent in every client —
the message just hangs for a minute-plus, indistinguishable from a wedged session.
The hook contract has no user-notice channel (observer-only), so after a successful
choose this follower checks the fleet projection once: if the model is not already
resident it posts a desktop notification ("loading — first tokens in a minute or
two") and spawns one bounded daemon watcher per model that reports the OUTCOME —
warm-and-serving, or the host-pin coin-flip failure with its remedy (close heavy
desktop apps, send again). Steady state (model already resident) notifies nothing.
Choice-contention visibility (added 2026-12-20): a deliberate dashboard choice is
silently overridden when the next interactive message re-fires choose for a different
model — correct by design ("your active conversation is your choice") but invisible,
which reads as "the dashboard doesn't work". The follower now reads the pin holder
before firing and, when the fire moves it, says so: "choice moved X \u2192 Y — your
active conversation took the pin". Steady state (conversation and pin already agree)
is silent.

Opt out with EMPYREAN_CHOICE_NOTIFY=0; headless sessions (no display/session bus)
skip automatically. All of it is best-effort: inference is never the price of
visibility, every failure here is silent by design.
"""
import os
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

_FLEET_HOSTS = ("127.0.0.1:8098", "localhost:8098")
_INTERACTIVE_PLATFORMS = {"cli", "tui", "acp", "desktop"}
_CHOICE_TTL_S = 60.0
_CHOICE_FAIL_COOLDOWN_S = 60.0
_WATCH_TIMEOUT_S = 300.0
_WATCH_POLL_S = 5.0

_choice_state = {"model": None, "fired_at": 0.0}
_choice_failures: dict = {}
_watchers: dict = {}


def _is_fleet_endpoint(base_url: str) -> bool:
    u = (base_url or "").strip().lower()
    if not u:
        return False
    extra = [h.strip().lower() for h in os.environ.get("EMPYREAN_FLEET_HOSTS", "").split(",") if h.strip()]
    if any(host in u for host in (*_FLEET_HOSTS, *extra)):
        return True
    try:
        parsed = urllib.parse.urlparse(u if "://" in u else f"http://{u}")
        host = (parsed.hostname or "").lower()
        port = parsed.port
        if port == 8098 and host:
            return True
        if port == 8443 and host.endswith(".ts.net"):
            return True
    except Exception:
        pass
    return False


def _fleet_root(base_url: str) -> str:
    root = (base_url or "").rstrip("/")
    if root.endswith("/v1"):
        root = root[: -len("/v1")]
    return root


def _auth_headers() -> dict:
    key = os.environ.get("EMPYREAN_API_KEY") or ""
    return {"Authorization": f"Bearer {key}"} if key else {}


def _fire_choose(base_url: str, model: str, timeout: float = 5.0) -> bool:
    """POST the fleet's choose action. True only on 2xx — every failure is the
    inference path's own honest error to surface, never this follower's."""
    root = _fleet_root(base_url)
    if not root:
        return False
    url = f"{root}/admin/models/{urllib.parse.quote(model, safe='')}/choose"
    req = urllib.request.Request(url, method="POST")
    for name, value in _auth_headers().items():
        req.add_header(name, value)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def _fetch_fleet(root: str, timeout: float = 3.0):
    """GET /admin/fleet, parsed. None on any failure — visibility never costs inference."""
    import json

    if not root:
        return None
    req = urllib.request.Request(f"{root}/admin/fleet", method="GET")
    for name, value in _auth_headers().items():
        req.add_header(name, value)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8", "replace"))
    except Exception:
        return None


def _model_state(fleet_body, model: str):
    """The model's fleet state string ('cold'/'loading'/'resident'/'failed'/...) or
    None when the projection doesn't say — never guessed."""
    if not isinstance(fleet_body, dict):
        return None
    models = fleet_body.get("models")
    if not isinstance(models, list):
        return None
    for entry in models:
        if isinstance(entry, dict) and entry.get("id") == model:
            state = entry.get("state")
            return state if isinstance(state, str) else None
    return None


def _pinned_model(fleet_body):
    """Which model currently holds the pin (the choose), or None. The pin is the
    fleet's record of the operator's deliberate selection — a choose that moves it
    IS a contention event the operator deserves to see."""
    if not isinstance(fleet_body, dict):
        return None
    models = fleet_body.get("models")
    if not isinstance(models, list):
        return None
    for entry in models:
        if isinstance(entry, dict) and entry.get("pinned") is True:
            mid = entry.get("id")
            return mid if isinstance(mid, str) else None
    return None


def _is_virtual_entry(fleet_body, model: str) -> bool:
    if not isinstance(fleet_body, dict):
        return False
    models = fleet_body.get("models")
    if not isinstance(models, list):
        return False
    for entry in models:
        if isinstance(entry, dict) and entry.get("id") == model:
            return "pinned" not in entry and "file" not in entry
    return False


def _resolve_virtual_target(root: str, model: str, fleet_body, timeout: float = 3.0):
    import json

    if _pinned_model(fleet_body):
        return None
    req = urllib.request.Request(
        f"{root}/v1/models/{urllib.parse.quote(model, safe='')}",
        method="GET",
    )
    for name, value in _auth_headers().items():
        req.add_header(name, value)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            card = json.loads(resp.read().decode("utf-8", "replace"))
    except Exception:
        return None
    if not isinstance(card, dict) or not card.get("virtual"):
        return None
    target = card.get("routes_to")
    return target if isinstance(target, str) and target else None


def _session_has_desktop() -> bool:
    return bool(
        os.environ.get("DISPLAY")
        or os.environ.get("WAYLAND_DISPLAY")
        or os.environ.get("DBUS_SESSION_BUS_ADDRESS")
    )


def _notifications_enabled() -> bool:
    return os.environ.get("EMPYREAN_CHOICE_NOTIFY", "1").lower() not in ("0", "false", "off")


def _notify(summary: str, body: str) -> None:
    """Best-effort desktop notification — the only user-visible channel a hook process
    actually has. Fire-and-forget; absence of notify-send or a notification daemon is
    silent by design."""
    if not _notifications_enabled() or not _session_has_desktop():
        return
    try:
        subprocess.Popen(
            ["notify-send", "-a", "Empyrean", "-t", "10000", summary, body],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception:
        pass


def _watch_load(root: str, model: str) -> None:
    """Bounded outcome watcher: the load either completes (say warm), fails (say the
    coin-flip remedy — a bare hang never teaches), or outlives the window (say nothing —
    the inference path's own error is the honest surface there)."""
    deadline = time.monotonic() + _WATCH_TIMEOUT_S
    try:
        while time.monotonic() < deadline:
            time.sleep(_WATCH_POLL_S)
            state = _model_state(_fetch_fleet(root), model)
            if state == "resident":
                _notify("Empyrean", f"{model} warm — serving now.")
                return
            if state == "failed":
                _notify(
                    "Empyrean load failed",
                    f"{model}: the host-pin margin is a coin flip — close heavy desktop "
                    "apps (browser, software center) and send the message again.",
                )
                return
    finally:
        _watchers.pop(model, None)


def _ensure_watcher(root: str, model: str) -> None:
    if model in _watchers:
        return
    _watchers[model] = True
    try:
        threading.Thread(target=_watch_load, args=(root, model), daemon=True).start()
    except Exception:
        _watchers.pop(model, None)


def _after_choose_visibility(base_url: str, model: str, fleet_body=None) -> None:
    """One fleet read after a successful choose: already-resident is the steady state
    and stays silent; anything else is a wait the operator deserves explained."""
    try:
        root = _fleet_root(base_url)
        state = _model_state(fleet_body if fleet_body is not None else _fetch_fleet(root), model)
        if state is None or state == "resident":
            return
        _notify("Empyrean", f"{model} loading — first tokens in a minute or two.")
        _ensure_watcher(root, model)
    except Exception:
        pass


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
    # One projection read BEFORE the fire: the pin holder at this moment is the
    # operator's standing choice — if this fire moves it, that is the contention
    # event (dashboard pick silently overridden by the next message) and it must
    # not be silent. A failed read never blocks the fire: inference first.
    pre_fire_fleet = _fetch_fleet(_fleet_root(endpoint))
    target = model
    if _is_virtual_entry(pre_fire_fleet, model):
        resolved = _resolve_virtual_target(_fleet_root(endpoint), model, pre_fire_fleet)
        if not resolved:
            _choice_state["model"] = model
            _choice_state["fired_at"] = now
            return
        target = resolved
    if _fire_choose(endpoint, target):
        _choice_state["model"] = model
        _choice_state["fired_at"] = now
        _choice_failures.pop(model, None)
        pinned = _pinned_model(pre_fire_fleet)
        if pinned and pinned != target:
            _notify(
                "Empyrean choice moved",
                f"{pinned} \u2192 {target} — your active conversation took the pin. "
                "Choose in the dashboard to move it back.",
            )
        _after_choose_visibility(endpoint, target, pre_fire_fleet)
    else:
        _choice_failures[model] = now + _CHOICE_FAIL_COOLDOWN_S


def register(ctx) -> None:
    ctx.register_hook("pre_api_request", _on_pre_api_request)
