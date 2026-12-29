# Harness research — is Hermes/OMH the right pairing for Empyrean?

Research conducted 2026-12-24. Evidence base: fleet logs (`/tmp/rx9060xt-radiance.log*`),
Hermes logs on both machines (local + skygyard via tailscale), alpha-01 telemetry
(1,282 timed production requests), and a survey of the open-source harness landscape
plus academic cache-awareness literature.

---

## 1. What the telemetry proves

Fleet-wide truth across **1,282 production requests** (alpha-01 telemetry):

| Measurement | Value | Reading |
|---|---|---|
| Requests with prompt > 30K tokens | **82%** | Nearly all traffic is overhead-dominated — the harness's fixed cost (system prompt + tools + memory) dwarfs user content |
| First-turn input tokens (median, local) | **~29.7K** | Pure harness overhead before the user says anything |
| Cache-stable requests (hit ≥ 80%) | mean TTFT **5.6s** | The pairing works beautifully when the prefix is stable |
| Cache-unstable requests (hit < 20%) | mean TTFT **50.1s** | 15% of requests — but they consume **over half of all TTFT hours** (2.4h of 4.59h total) |
| Full-prefix-miss events (cached=0, prompt > 20K) | **71** | The harness mutated the supposedly-invariant prefix 71 times |
| Total prefill | 80.8M tokens | 72.3M cached (89%), **8.5M recomputed** — most of it avoidable |
| Context utilization | mean 37%, p90 62% | Pressure is episodic — but catastrophic when it hits (13 reqs over 90%) |

**The single largest measurable cost of the current pairing is prefix instability.**
Not model quality, not decode speed — the harness mutating bytes the engine could have
served from cache. A 9× TTFT penalty per incident, concentrated in exactly the long
sessions the operator cares most about.

## 2. The pain inventory, ranked by measured cost

### 2.1 Prefix mutation (the big one — hours of dead time)

Hermes constructs prompts with volatile elements baked into the prefix: memory
augmentation injected into the system region (the December incident — 86% of requests
augmented with *unrelated* projects, and each injection busted the 42K-token cached
prefix), per-turn timestamps, session variables. Every mutation re-prefills tens of
thousands of tokens. The memory sidecar incident is documented in `engine/AGENTS.md`;
the telemetry above quantifies the ongoing cost even after the sidecar was corrected.

### 2.2 The compaction death spiral (total session failure, not slowness)

Measured on skygyard: 19 compression attempts, mean **64s of dead time each** (max
179s — three minutes of silence), with 7 of 19 aborted institutionally
(`lock_contended`, `snapshot_stale`). The terminal failure mode: once a session
crosses ~60K tokens in a 65,536 window, the compaction *prompt itself* (~59.5K) leaves
under 6K of generation room; a reasoning model burns 1.5–1.9K on thinking and hits
`finish=length`; the truncated summary is unusable; the harness retries the oversized
session into a 400. **Compaction is a process that must itself fit in the window it is
trying to shrink — and in this pairing it doesn't.** Four `context_length_exceeded`
refusals in the fleet log are all this loop.

### 2.3 Tool-payload overhead (~24K tokens per session, always)

`tool_search` defers 62 tools (~21–24K tokens) and re-derives the visible/deferred
split per session. This exact behavior — *reselecting the tool subset per call* — is
the one anti-pattern the 19-harness academic survey (`arxiv:2612.11419`) singles out
by name as cache-destructive. The tool list sits at the head of the prefix: changing
it invalidates everything.

### 2.4 Ceiling mismatches (400 refusals the operator sees)

Hermes computes compaction thresholds from the ceiling it *thinks* the model has;
skygyard's config (`threshold: 0.50`) implies compaction at 32K against a 65,536
window — yet sessions reached 125K because compaction was failing (§2.2), and the
`effective_threshold` telemetry shows 55,705 (85%) regardless of the configured 0.50
— the harness's internal clamps silently override operator intent. The fleet honestly
advertises `max_model_len` in `/v1/models`; the harness does not faithfully use it.

### 2.5 Vendor churn (recurring maintenance tax)

Two machines, two materially different `config.yaml` schemas (compression API v2
checkpoint contracts, `codex_gpt55_autoraise`, keys that appear and vanish). The
`mergeHermesConfig` repair machinery exists in the TUI precisely because upgrades
break running configs. OMH alone is **245 Python modules** of platform surface on
skygyard. This is the cost of riding someone else's fast-moving platform.

### 2.6 What is NOT a pain point

Decode speed (82% mean draft accept), fit physics, conversion, fleet control —
the engine side of the pairing is healthy. The pain is concentrated in the
harness's context discipline.

## 3. What Hermes/OMH actually is (the honest inventory)

Measured usage truth: **22 of 24 recent sessions were cron** — automation, not
interactive coding. Hermes here is a *personal-agent platform*: telegram/qq/weixin
gateways, cron scheduling, a skills ecosystem actively used (skygyard's logs are full
of clawhub skill installs), OMH memory, title generation, TTS, kanban decomposition.
The interactive-coding lane is already served by other tools (Devin, aider-class
CLIs). **Any replacement discussion must reckon with this: replacing Hermes means
replacing a messaging+automation+memory platform, not a coding CLI** — that is years
of scope, and the user is demonstrably invested in the skills ecosystem.

## 4. The landscape (December 2026)

### Coding agents — none replace the platform role

| Agent | Cache-awareness status | Fit for this pairing |
|---|---|---|
| **OpenCode** (232k★, MIT) | Actively fixing cache stability (PR #14743: system-prompt splitting, tool-order sorting, frozen dates) but with known open wounds (issue #37489: plan/build tool-list mutation busts cache; compaction writes a divergent prefix onto the session cache key — *the same bug class as Hermes*) | Best-in-class open coding agent; still cache-naive in exactly the ways that cost hours here |
| **Aider** (Apache-2.0) | Cloud-oriented prompt caching (Anthropic/DeepSeek APIs); append-only discipline transfers, but no local-KV awareness | Strong git-native coding loop, wrong layer for the measured pain |
| **Goose / Codex CLI / OpenHands / Cline** | None advertise local-KV cache discipline | Same class |

Notably: `oc-prefix-cache` — a community opencode plugin built by someone running
**Qwen3.8-27B on ROCm**, the exact model class in this fleet — exists precisely
because stock harnesses fail at this. It fingerprints stable prefixes and pins them
in llama.cpp slots. The pain is industry-wide, not Hermes-specific.

### Memory layers

| System | Architecture | Pairing relevance |
|---|---|---|
| **mem0** | Extraction LLM distills facts; app injects into prompt | Injection-based — the architecture that caused the December incident |
| **Zep/Graphiti** | Temporal knowledge graph, validity windows | Strong correctness story; still injection-shaped unless used as a tool |
| **Letta** (ex-MemGPT) | **Agent manages its own memory files (MemFS), git-backed** | Architecturally right for this pairing: memory is a *tool the agent calls*, never bytes injected into the prefix — nothing volatile ever lands in cacheable space |

The December incident was not a bug in one memory implementation — it was the failure
of *injection-based memory* as a category. Retrieval-as-tool is the correct shape.

### The academic frontier — and the key strategic finding

| Paper | Finding | Consequence for Empyrean |
|---|---|---|
| **"Residency Is Not Enough"** (arxiv 2612.11419) | Surveyed 19 harnesses. Traffic is nearly append-only *except specific agent behaviors*. A **serving-layer history stabilizer** — batching rewrites without changing the agent — cut prefill 40% on live SWE-bench tasks with no quality change | **The fix can live in the serving layer. Empyrean IS the serving layer.** |
| **Portal** (arxiv 2612.19499) | Token-level *visibility control* primitive in the engine: harness sends the unchanged prompt plus a visibility bitmap; engine preserves prefix reuse while attending only to visible tokens. ~98% hit rates, 63–86% uncached-prefill reduction | Harnesses stop needing cache-awareness entirely. Compaction becomes visibility-flipping instead of rewriting — **the death spiral is impossible because nothing is ever rewritten** |
| **TokenPilot** (2606.17016) | Canonicalization operator: substitute volatile runtime markers with static placeholders at the harness level | Directly applicable to timestamp/session-var prefix mutation |
| **"Don't Break the Cache"** eval | Dynamic content belongs at the END of the system prompt; dynamic function calling and volatile tool results are the top cache killers | Design rules for any harness, ours included |
| **CtxCache** | 15-cause taxonomy of prefix invalidation; 0% → 48.9% cache-read recovery in-process | The taxonomy is a checklist for a cache-native harness |

## 5. The strategic synthesis

Three honest options:

**A. Adopt another harness.** Rejected as the primary move: no open coding agent
replaces the gateway/cron/skills/memory platform role, and the leading candidate
(OpenCode) has the same cache-naivety bug class measured here. You would trade a
platform you know for a CLI-shaped tool that doesn't fit the usage pattern (22/24
cron sessions) — while keeping the core pain.

**B. Fix Hermes's pairing from the outside.** Partially possible (config baselines,
the empyrean-choice plugin) but the deep fixes — injection memory, per-session tool
reselection, volatile prefix fields — are architectural, inside 245 modules of
fast-moving upstream platform. You do not control the rewrite surface.

**C. Put the intelligence in the layer you own: the serving engine.** The research
converges on this: *the serving layer can recover most of the loss without any harness
cooperation at all* (history stabilizer, 40% prefill cut), and the endgame primitive
(Portal-style visibility control) makes harness cache-naivety irrelevant. Every client
benefits — Hermes today, whatever replaces it tomorrow, the TUI, scripts. This is the
only option that compounds.

**Recommendation: C as the foundation, with a thin cache-native reference harness as
the proof-of-contract — not a Hermes replacement.**

1. **Empyrean-side, harness-agnostic (the moat):**
   - *History stabilization*: the engine already has prefix-cache checkpoints every
     2048 tokens and host-tier KV offloading; extend toward rewrite-tolerant reuse
     (nearest-checkpoint rollback rather than strict byte-prefix matching — the
     machinery oc-prefix-cache had to fake from outside llama.cpp, Empyrean can do
     natively).
   - *Visibility-controlled compaction* (Portal primitive): never rewrite history;
     mark spans invisible. Compaction becomes free of the death spiral by
     construction — the compaction prompt no longer needs to fit the whole session
     because invisible spans cost nothing.
   - *Memory-shaped eviction*: prefer evicting spans marked invisible.

2. **Hermes pairing layer (controlled surface, small):**
   - Move memory from injection to retrieval-tool (the Letta shape) — possibly
     reviving `empyrean-memory` as a *tool-backed* service rather than an augmenting
     sidecar. This removes the single largest measured prefix-mutation source.
   - Ship a documented compression-baseline config in the AI driver kit (threshold
     0.80/protect 12 now lives only in machine-local config).

3. **Thin reference harness (the honest version of "build our own"):**
   - A minimal agent loop — a few hundred lines, not a platform — that demonstrates
     the pairing contract: static prefix, dynamic-content-at-the-end, stable tool
     list, visibility-native compaction, memory-as-tool, `/v1/models`-derived
     ceilings. It exists to *prove the contract and benchmark it*, and to serve the
     interactive lane where Hermes is heaviest. If it earns adoption, grow it; if
     not, the engine-side work stands alone and benefits every client regardless.

### What this is not

Not a Hermes replacement program. The platform (gateways, cron, skills, OMH's working
parts) stays. The thesis is narrower and stronger: **the measured pain is a
cache-discipline failure, the fix belongs in the layer Empyrean owns, and a small
reference harness proves the contract** — after which the question "which harness"
matters much less, because any harness stops being able to hurt you.

### First measurements to close the loop

The alpha telemetry already captures everything needed: `cached_tokens/prompt_tokens`
per request is the pairing-quality metric. Any change above should move the
cache-stable share from today's 82%-of-requests toward ~98% (Portal's number) and the
mean TTFT toward the 5.6s the cache-stable cohort already enjoys. The 2.4 hours of
TTFT waste per 1,282 requests is the baseline to beat.

---

## 6. The vault literature pass (2026-12-24, skygyard IKAROS vault)

The operator's research vault (9.6 GB, now sshfs-mounted at `~/skygyard-vault`,
systemd-user persistent) holds directly on-point literature the web survey missed.
Each finding below was read from the paper, not its abstract. The vault also contains
the operator's own doctrine (see §6.5), which independently converged on several of
this document's recommendations.

### 6.1 HarnessTax (Berkeley — Stoica/Zaharia group, arXiv 2612.05657, Dec 2026)

The first systematic harness study: 8 models × 3 production harnesses (Claude Code,
Codex, Pi) × 4 benchmarks. Findings:

- **The harness barely moves success rate but moves cost up to 5.1×** (median tax
  1.33×). Evaluations reporting only success miss the entire cost dimension.
- **Pi — four tools — sits on the cost-success Pareto frontier of every benchmark.**
  Harness complexity is mostly cost, not capability.
- The cost decomposition names exactly what our telemetry measured: system prompt,
  tool definitions re-sent every call (including tools never called), accumulated
  context, subagent fan-out (Codex subagents: +3.0× cost, no success gain).
- **Aggressive compaction measurably LOWERS success rate**; moderate compaction
  raises cost. Compaction policy is a quality knob, not just a cost knob.
- Where harnesses do genuinely matter: system-level robustness features the model
  cannot provide (command timeouts, large-image resizing) — capability, not context.

### 6.2 Letting Models Manage Their Own Context (NVIDIA, arXiv 2611.34147, Nov 2026)

The most consequential paper for this project. NVIDIA's NOOA harness gives the MODEL
a context API — `collapse(range, summary)` replaces a span with a summary; collapsed
events are **archived by tag, retrievable on demand**, never deleted. Findings:

- **Model-driven compaction beats harness-driven threshold compaction** — GPT 6.1
  nearly triples its score at a 32K budget (21% → 56%); Kimi gains with up to 41%
  fewer input tokens. The harness threshold heuristic I tuned yesterday (0.80/12) is
  the baseline they beat.
- **Suffix KV reuse is validated on a hybrid Qwen**: their SGLang prototype reuses
  the KV of the unchanged suffix after an edit (the approximation §5/Phase-2 of this
  document flagged as risky) — on **Qwen3.6-27B, the same hybrid linear/full-attention
  family as this fleet's qwen3.8** — with accuracy delta **+0.000 ± 0.02** and
  12.6–15.1% prefill compute saved per request. The hybrid-model correctness risk is
  empirically retired by the closest possible evidence.
- Their framing is the endgame verbatim: "a new co-design frontier: models trained to
  manage their own context, served by inference engines that support KV cache editing."

### 6.3 RebaseKV (arXiv 2611.35764, Nov 2026) — the third primitive

Adds a serving primitive neither Portal nor NVIDIA covers: when the new prompt shares
most of its mass with the old one but is NOT a visibility edit (a role-prefix swap in
multi-agent handoffs — and by extension: memory injection, harness switches), decode
optimistically from the position-adjusted inherited cache **while the exact prefill
runs concurrently on the same GPU**, then rebase the accepted tokens onto the fresh
cache after a short window. 2.95× faster handoff TTFT, accuracy statistically
indistinguishable. Critical negative result backing the analysis in §2: permanent
stale-cache reuse is catastrophic (90.6% → 75.4% accuracy; role-conditioned behavior
collapses) — only BOUNDED optimism is safe. Empyrean's speculative-decoding machinery
(draft/verify) is structurally the same shape as the rebase-verify step; the engine
already owns most of the moving parts.

### 6.4 You don't need long context (Moonshot, Nov 2026) — the strategic reframe

Later tokens cost more to generate than earlier ones — up to 7× — because decode cost
scales with context depth. Across long-horizon tasks, **frequent compaction with short
contexts sacrifices little to no accuracy**; even one-action-per-context degrades
gracefully. Consequence for fleet posture: the 192K window is not a free lunch even
when it fits — every decode step in a 120K-deep context pays the depth tax. The goal
is not "escape compaction via huge windows"; it is **make compaction cheap and correct
enough to use constantly, and keep the big window for genuinely long spans**. This
inverts the priority of the engine work: cheap compaction IS the latency strategy,
and suffix-reuse/visibility primitives are what make it cheap.

### 6.5 The operator's own doctrine (Hermes/ + Session Continuity notes)

The vault documents a manually-evolved three-layer memory practice: Hermes memory
(2,200-char injected cap), OMH typed recallable records, **the Obsidian vault as the
deep layer**, with write-through persistence rules and State-note reorientation after
every compaction. The operator has ALREADY built, by hand, the memory-as-tool
architecture §5 recommends — the harness just doesn't know it exists. The reference
harness's memory layer should be a thin bridge onto this exact practice (vault State
notes as first-class memory objects), not a new invention. The vault's AI-Native OS
program (observability-first, evidence-before-complexity, golden traces) is the same
engineering doctrine this project's telemetry-first approach follows.

### 6.6 Supporting cast (read at abstract level)

- **SideQuest** (NVIDIA, COLM 2026): the model itself flags stale tool calls for
  eviction — model-driven KV management as a capability, the training-side ancestor
  of the NOOA API.
- **Delegent** (Waterloo, 2611.33098): delegate easy subtasks to small models **on
  hardware you already own** — the exact validation of this fleet's multi-model shape;
  a harness should route subtask difficulty across resident models.
- **TokenEconomizer** (Berkeley/MSR): black-box controller cuts cost 18–31% via
  micro-skill injection, pruning persistently-unused tools, and failure-loop
  intervention — note the tension: pruning tools mutates the tool list, which busts
  prefix caches; a cache-aware harness pins the list and gates at execution instead.
- **Harness² / OO-Harness** (Google): harnesses as evolvable, inheritable,
  task-routed code — if the reference harness grows, this is the growth shape.
- **Tools Need Not Speak in Text** (Tsinghua): tool outputs compressed to latent
  tokens, 70–89% token reduction — training-dependent, further out, but the logical
  end of context pressure relief.

## 7. Revised synthesis after the vault pass

The vault literature does not overturn §5's direction — it sharpens, de-risks, and
partly reorders it:

1. **Phase 0 (divergence-shape telemetry) stands unchanged** — still the cheap,
   decisive first move. The mutation taxonomy from CtxCache gives the classification
   vocabulary; the fleet's own telemetry pipeline is the transport.
2. **The endgame is KV cache editing as a first-class engine capability**, with THREE
   independent validated primitives instead of one speculative one: visibility
   control (Portal), suffix reuse (NVIDIA, de-risked on hybrid Qwen), optimistic
   rebase (RebaseKV). They compose: visibility edits for deletion-shaped mutations,
   suffix reuse for replacement-shaped ones, optimistic rebase for everything else
   and for TTFT hiding.
3. **The harness shape is now evidence-backed, not taste**: thin (HarnessTax's Pi
   result), model-driven context management via collapse/archive/retrieve (NVIDIA),
   memory-as-tool over injection — which the operator already practices manually.
4. **Priority inversion**: cheap correct compaction outranks big-window comfort. The
   window is the safety net; compaction cost is the everyday tax. Empyrean's engine
   work should be ordered: measurement → suffix reuse/visibility for edit-shaped
   mutations → the compaction primitive that never spirals → optimistic rebase as
   the polish.
5. **Small-model delegation is a fleet feature, not a harness luxury** (Delegent) —
   the reference harness should route difficulty across the fleet's residents rather
   than treating the biggest model as the only brain.
