# Choosing which model to run (screen first, measure second)

Do not download candidates to find out whether they are good. Benchmarks answer capability;
a byte-count answers speed; only fit needs a measurement. Run them in that order.

## Stage 1 — capability screen from published data (minutes, no download)

Pull the vendor model card and any public leaderboard for every candidate. Reject on evidence
before spending bandwidth or GPU time.

- **Read the card's own benchmark table against its own comparison set.** Vendors publish
  tables that include competitors; the candidate often loses on the axis you care about.
  - A model that trails a *smaller* sibling on tool-use or agentic rows is not a capability
    upgrade regardless of parameter count. Check the rows you actually need, not the average.
- **Read the card's stated limitations.** These are written by the authors and are usually
  candid about runtime immaturity. "Support for X in local runtimes is new, speed varies by
  runtime and hardware" is a direct warning that throughput will disappoint.
- **Reject on architecture before download** if the runtime cannot load it (see Stage 3).
- **Distrust raw popularity.** Download counts measure hype, packaging and age, not fitness for
  your machine. A repo with millions of downloads can be 76 GB at its smallest quant.

**Recency is a two-sided input.** Weight it when the user asks, but never as a proxy for speed:
- Newer buys capability and pays for it in kernel maturity. A four-day-old release can be the
  slowest model tested; a six-month-old one can win by 8x.
- A recent model is only a candidate if a quant exists that fits the memory budget. Check the
  smallest published quant first — many new flagships start at 30–76 GB.

## Stage 2 — predict speed from bytes (seconds, arithmetic only)

For a candidate that survives Stage 1, compute bytes read per token and divide by measured
bandwidth (`references/ceilings.md`, `scripts/ceiling.py`). No download needed.

Bytes per token:
- dense weights read once per token;
- active experts: `top_k / n_experts × expert bytes`;
- LM head — **check for tied embeddings**; an untied head at a large vocab is often the single
  largest per-token item and can be 30–40% of the total;
- KV at the working context.

Architecture facts that decide the outcome and are invisible to leaderboards:
- **active params** (MoE top-k) set speed; total params set quality;
- **tied vs untied embeddings** and **vocab size** swing the per-token read by hundreds of MiB;
- **looped architectures** re-read their weights per pass — a 24-block model with 3 passes
  reads like a 48-block one, so a "3B active" label can mean 3.6 GiB per token;
- **hybrid attention** (sliding window, linear/SSM layers) shrinks KV dramatically and is what
  makes long context affordable.

Then rank by predicted tok/s and keep 2–3 finalists.

## Stage 3 — verify loadability before downloading

Parse the GGUF header from a byte range instead of pulling the checkpoint:
range-fetch the first ~32 MB and read `general.architecture`, `block_count` and the tensor count.

- A file can carry the right name and still be a superseded pre-release layout. Compare the
  declared architecture against what the runtime registers.
- Confirm the arch string is registered in the build (`llama-arch.cpp`, or the engine's
  equivalent). A runtime with 181 architectures can still lack the one you want, and
  `--override-kv` cannot rewrite an architecture's KV prefix.
- Ternary / exotic-quant repos usually need a specific fork, not mainline.

## Stage 4 — measure only the finalists

Now use the normal loop: launch, bench, greedy-equivalence, quality probes. This is the only
stage that costs GPU time, and it should cover 2–3 models, not a dozen.

What measurement still buys you, that no leaderboard provides:
- real tok/s and prefill on *this* device;
- percentage of the byte ceiling actually achieved, which is a kernel-maturity signal and can
  vary 3x across architectures;
- the gap between advertised and delivered (a model can sit at 39% of ceiling because its
  custom ops have no tuned path yet);
- chat-template traps: which reasoning knob is real (`enable_thinking` vs `reasoning_effort` vs
  neither), and whether the model can stop reasoning at all;
- lossless-ness of any launch flag you plan to keep.

## Two factors stack in favour of small-active MoE

An A1B-class model both reads less per token *and* achieves a higher fraction of its ceiling
than an A3B on the same backend, because fewer experts means fewer tiny dispatches. The measured
gap can be ~2x where the byte math alone predicts ~25%. Check dispatch-bound behaviour before
assuming bandwidth is the only limit.

## Report the trade, not a single winner

Present capability axes separately (agentic/tool-use vs knowledge/recall) and let the user pick
per workload. Prefill scales far more than decode across model sizes, so for agentic or
long-context work rank on prefill, not decode.

## Downloading

Use the hub CLI, not plain `curl`. On one connection `curl` to the Hub measured 2.8–10 MB/s;
the CLI (parallel xet transfer) sustained 60–87 MB/s — a 15–30x difference on multi-GB pulls.
