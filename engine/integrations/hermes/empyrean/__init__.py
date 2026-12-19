"""Empyrean provider profile — the local mesh fleet, first-class instead of "custom".

What makes empyrean different from a generic OpenAI-compatible endpoint:

* **Keyless by design.** The fleet's operator posture is loopback-keyless (the
  socket test is the boundary); mesh peers authenticate by vallum handshake
  identity, not bearer keys. No credential is needed, ever, on any machine.
* **One endpoint everywhere in the mesh.** Locally the fleet serves
  127.0.0.1:8098 directly; on every other mesh member the radcore tunnel
  exposes the same 127.0.0.1:8098. One configuration travels unchanged —
  that is the seamlessness this profile exists to encode. EMPYREAN_BASE_URL
  overrides for direct-to-remote experiments.
* **Reasoning rides top-level ``reasoning_effort``** clamped to the
  OpenAI-compat wire set — the engine's accepted surface, verified in
  production probes (``none`` included, for the reasoning-token-consuming
  models where a short probe must not come back empty).
* **The picker shows models, not routing aliases.** The fleet's /v1/models
  lists canonical models plus routing aliases (``default``/``coding``/``fast``
  …) as sibling entries — correct for the API, chaos for a model picker.
  Aliases carry a ``parent`` pointing at their canonical model; fetch_models
  drops them so the picker reflects what the fleet actually IS, updating itself
  as the fleet gains or loses models. Aliases stay valid inference targets —
  they just never belonged in a list of models.
"""

from typing import Any

from agent.reasoning_effort import OPENAI_COMPAT_WIRE_EFFORTS, clamp_effort
from providers import register_provider
from providers.base import ProviderProfile



# ---------------------------------------------------------------------------
# The choice-follower — "your active conversation is your choice" (2026-12-20)
#
# The fleet's pin machinery makes eviction impossible, which is what protects a
# running session from background noise — but it also means a model the operator
# deliberately picks in the picker cannot load until the previous choice retires.
# The fleet's `choose` action performs that switch atomically (pin the choice,
# unpin the rest, let the demand algebra retire them gracefully). This follower's
# one job: fire that action when the operator's INTERACTIVE conversation wants a
# model the fleet does not currently serve as its choice.
#
# Intent model, honestly stated:
#   * Only interactive processes count (stdin is a tty). The gateway daemon, cron
#     and one-shot runners never choose — background traffic stays powerless,
#     which is the entire point of the pin.
#   * Only MAIN-TURN requests count. Auxiliary tasks (vision, compression, title
#     generation, memory consolidation) are noise even inside an interactive
#     session: they must never retune the fleet out from under the conversation.
#     The aux funnel is detectable in the call chain — every aux attempt passes
#     through agent/auxiliary_client.py's relay — so its presence in the stack
#     vetoes the fire. This is a read-only, fail-closed coupling to upstream
#     module layout: if detection is inconclusive, nothing fires and the feature
#     degrades to off rather than choosing wrongly.
#   * The fire is synchronous and cheap: choose itself is milliseconds server-
#     side (it flips pins and enqueues demand; the load completes
#     asynchronously), and inference demand joins the in-progress load — so the
#     first message after a switch simply waits out the cold load instead of
#     dying to an honest-but-useless refusal.
#   * Re-fires are TTL-bounded (the pin state could have changed behind us) and
#     failures cool down, so a down fleet never adds latency beyond one fast
#     connection-refused per minute.
# ---------------------------------------------------------------------------

_CHOICE_TTL_S = 60.0
_CHOICE_FAIL_COOLDOWN_S = 60.0

_interactive_cache: list = []  # one-element box: process-lifetime constant
_choice_state = {"model": None, "fired_at": 0.0}
_choice_failures: dict = {}
_detection_warned = {"done": False}


def _interactive_process() -> bool:
    import sys

    if not _interactive_cache:
        try:
            _interactive_cache.append(bool(sys.stdin.isatty()))
        except Exception:
            _interactive_cache.append(False)
    return _interactive_cache[0]


def _main_turn_caller() -> bool:
    """True only when the call chain is the agent loop's own request path.

    Aux tasks funnel through agent/auxiliary_client.py even when they run inside
    a turn (vision mid-conversation nests the turn frames OUTSIDE the funnel), so
    the funnel's presence anywhere in the chain is the veto, checked first."""
    import sys

    frame = sys._getframe(1)
    aux = False
    main = False
    depth = 0
    try:
        while frame is not None and depth < 60:
            fname = frame.f_code.co_filename.replace("\\", "/")
            if fname.endswith("agent/auxiliary_client.py"):
                aux = True
                break
            if "/agent/turn_" in fname or fname.endswith("agent/conversation_loop.py"):
                main = True
            frame = frame.f_back
            depth += 1
    except Exception:
        return False
    if aux:
        return False
    if main:
        return True
    if not _detection_warned["done"]:
        _detection_warned["done"] = True
        try:
            import logging

            logging.getLogger(__name__).debug(
                "empyrean choice-follower: caller chain is neither aux nor turn — treating as non-interactive noise"
            )
        except Exception:
            pass
    return False


def _fire_choose(base_url: str, model: str, api_key: str | None, timeout: float = 5.0) -> bool:
    """POST the fleet's choose action. True only on a 2xx — every failure is the
    inference path's own honest error to surface, never this follower's."""
    import urllib.request
    import urllib.parse

    root = (base_url or "").rstrip("/")
    if root.endswith("/v1"):
        root = root[: -len("/v1")]
    if not root:
        return False
    url = f"{root}/admin/models/{urllib.parse.quote(model, safe='')}/choose"
    req = urllib.request.Request(url, method="POST")
    if api_key:
        req.add_header("Authorization", f"Bearer {api_key}")
    try:
        import urllib.error

        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def _follow_choice(*, base_url: str | None, model: str | None) -> None:
    """Fire the fleet's choose action when an interactive main-turn request names
    a model. Best-effort by design: never raises, never blocks meaningfully, and
    never fires for background or auxiliary traffic."""
    import os
    import time

    if not model:
        return
    # The profile's invariant is one endpoint everywhere — a missing base_url
    # means the resolution chain had nothing configured, not that the fleet moved.
    base_url = base_url or "http://127.0.0.1:8098/v1"
    if not _interactive_process():
        return
    now = time.monotonic()
    if _choice_state["model"] == model and now - _choice_state["fired_at"] < _CHOICE_TTL_S:
        return
    if now < _choice_failures.get(model, 0.0):
        return
    if not _main_turn_caller():
        return
    api_key = os.environ.get("EMPYREAN_API_KEY") or None
    if _fire_choose(base_url, model, api_key):
        _choice_state["model"] = model
        _choice_state["fired_at"] = now
        _choice_failures.pop(model, None)
    else:
        _choice_failures[model] = now + _CHOICE_FAIL_COOLDOWN_S


def normalize_empyrean_base_url(base_url: str) -> str:
    """Return the OpenAI-compatible base URL — users paste with or without /v1."""
    root = str(base_url or "").strip().rstrip("/")
    if root.endswith("/v1"):
        return root
    return (root or "http://127.0.0.1:8098") + "/v1"


class EmpyreanProfile(ProviderProfile):
    """Empyrean mesh fleet: keyless, mesh-invariant endpoint, wire-effort reasoning."""

    def runtime_base_url(self, *, api_key: str, default: str, env_url: str) -> str:
        return normalize_empyrean_base_url(env_url if env_url else default)

    def supported_reasoning_efforts(self, model: str | None) -> tuple[str, ...]:
        """The OpenAI-compat wire set — the engine accepts reasoning_effort
        top-level, and this is the honest ceiling across the roster."""
        return OPENAI_COMPAT_WIRE_EFFORTS

    def default_reasoning_config(self, model: str | None = None) -> dict | None:
        """Unset effort → medium, same shape as the custom profile: leaving the field
        off lets a reasoning model run at its ceiling, multiplying tokens and latency."""
        return {"enabled": True, "effort": "medium"}

    def build_api_kwargs_extras(
        self, *, reasoning_config: dict | None = None, **ctx: Any
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        """Top-level ``reasoning_effort`` — no ollama/groq special cases: the engine
        is one known implementation, and the wire set is its documented surface."""
        _follow_choice(base_url=ctx.get("base_url"), model=ctx.get("model"))
        top_level: dict[str, Any] = {}
        if reasoning_config and isinstance(reasoning_config, dict):
            effort = (reasoning_config.get("effort") or "").strip().lower()
            if effort == "none" or reasoning_config.get("enabled", True) is False:
                top_level["reasoning_effort"] = "none"
            elif effort:
                top_level["reasoning_effort"] = clamp_effort(effort, OPENAI_COMPAT_WIRE_EFFORTS)
        return {}, top_level

    def fetch_models(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        timeout: float = 8.0,
    ) -> list[str] | None:
        """Canonical models only — routing aliases carry ``parent`` and are dropped.

        The fleet serves aliases and canonical ids alike (they are valid inference
        targets and stay usable in config), but a picker that mixes ``coding`` into
        a list of checkpoints reads as clutter, and a newly added model drowns in it.
        Returning None here would fall back to a static list — the exact hardcoding
        this profile exists to avoid — so failures return the empty list instead."""
        import json
        import urllib.request

        from hermes_cli.urllib_security import open_credentialed_url

        url = normalize_empyrean_base_url(base_url or "") + "/models"
        req = urllib.request.Request(url)
        if api_key:
            req.add_header("Authorization", f"Bearer {api_key}")
        req.add_header("Accept", "application/json")
        req.add_header("User-Agent", "hermes-cli/empyrean-provider")
        try:
            with open_credentialed_url(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode())
        except Exception:
            return []
        items = data.get("data", []) if isinstance(data, dict) else []
        canonical = [
            item for item in items
            if isinstance(item, dict) and item.get("id") and not item.get("parent")
        ]
        from hermes_cli.chat_catalog import chat_catalog_ids

        return chat_catalog_ids(canonical)


register_provider(EmpyreanProfile(
    name="empyrean",
    display_name="Empyrean",
    description="Empyrean mesh fleet (keyless local inference, one endpoint on every machine)",
    env_vars=("EMPYREAN_API_KEY", "EMPYREAN_BASE_URL"),
    base_url="http://127.0.0.1:8098/v1",
))
