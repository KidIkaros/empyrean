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
