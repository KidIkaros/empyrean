# hermes integration — the empyrean provider plugin

`empyrean-provider/__init__.py` is the reference copy of the per-user hermes
model-provider plugin that makes the fleet first-class in hermes (and anything
sharing its config, e.g. Oh My Hermes): keyless, one endpoint on every mesh
machine, wire-effort reasoning, and **live catalog discovery** — the picker
reflects what the fleet actually serves, updating as the fleet gains or loses
models. Routing aliases (`default`/`coding`/`fast`…) are filtered out of the
picker but remain valid inference targets.

Install (per machine, per user):

```sh
mkdir -p ~/.hermes/plugins/model-providers/empyrean
cp empyrean-provider/__init__.py ~/.hermes/plugins/model-providers/empyrean/
```

Then once in hermes: `/model --refresh` to drop the picker cache. The wizard's
harness step writes the matching `providers:` config entry; this plugin is the
other half of the integration. Keep the deployed copies on all mesh machines
identical with this reference.

## Harness integration truths (discovered by dogfooding 2026-12-19 — do not re-derive)

- **hermes gates provider probes behind `if api_key:`** — `probe_profile_catalog`
  never calls the plugin's `fetch_models` when no key resolves. Correct heuristic
  for cloud providers, wrong for keyless-by-design local fleets. The fix is a real
  ring key in `EMPYREAN_API_KEY` (service scope suffices — `/v1/models` answers any
  authenticated key); ollama-class core bypasses are not available to plugins.
- **`model.base_url` in config is a TERMINAL relay for discovery** — with it set,
  the picker probes the raw endpoint and never consults the plugin (#121387 is
  load-bearing hermes design). It is a relic of the pre-plugin era: the profile
  carries the same endpoint. Remove it or the picker is alias-noise forever.
- **The picker cache is a fossil layer** — `provider_models_cache.json` preserves
  whatever the worst past probe saw. `/model --refresh` is mandatory after any
  provider-path fix, and the refresh only helps when the probe path itself is fixed.
- **Config fossils multiply silently**: `custom_providers` entries predate the
  plugin and can list routing aliases (`default`) as first-class models — a
  hijack vector, not just clutter. `providers.empyrean.default_model` is another
  silent preference layer. When the fleet's crown changes, audit all four:
  `model.default`, `providers.*.default_model`, custom_providers fossils, session bindings.
- **The harness system prompt is ~32k tokens** — first-turn TTFT on disciplined is
  ~100s cold (prefill-bound), then 0.78s warm (cache 30720/32734 — in-session
  prefix caching works perfectly). Every NEW session pays the cold cost again
  unless the fleet entry carries prefix-cache-save — an operator privacy decision,
  not a default.
- **64k context is half-eaten before the conversation starts** — 32k system prompt
  against max-model-len 65536. Compression at 50-85% fires early, and when aux
  calls are being evicted compression fails silently until the 78k refusal wall.
