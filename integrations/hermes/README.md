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
