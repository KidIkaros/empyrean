# Levers, by area, with measured evidence

Each lever is tagged:

- **[G]**: general.
- **[S: stack]**: seen on one stack; check whether it applies to yours.

The numbers come from real hill-climbs (see the README's results). Use them as priors, not promises.

## Startup and TTFT

- **[G] Persist every JIT, compile and autotune cache across restarts:** the SYCL/NEO/Triton/Inductor caches, the DeepGEMM cache and `~/.cache`.
  - Arc B390 / SGLang: 113 s → 43 s.
  - 4× RTX PRO 6000 / vLLM: about 22 min → 7 min on later starts.
- **[S: vLLM] mmap weight loading ran at about 60 MB/s on some filesystems:** 26 min for 27 GB. `--safetensors-load-strategy eager` brought it down to seconds.
- **[G] Use one compile worker** (`TORCHINDUCTOR_COMPILE_THREADS=1`) on memory-tight machines. Compile workers held about 6 GiB of transient memory.
- **[G] TTFT for short prompts is mostly scheduling and one forward pass.** Look at tokenizer, chat-template and sampler overheads before kernels.

## Decode

- **[G] Decode graphs (CUDA/XPU graph capture) are the first lever.**
  - Arc Pro B70: 14.4 → 28.4 tok/s.
  - SGLang XPU: 16 → 32 tok/s.
  - vLLM INT4: 11 → 27 tok/s.
- **[G] Speculative decoding, measured per step.**
  - **Prune the draft LM head's vocabulary** to the most-used blocks. The target still verifies against the full vocabulary, so output is unchanged.
    - B70 / vLLM: c1 37.9 → 48.2 (+27%), with 512 of 1,940 blocks (98.6% coverage).
    - B390 / SGLang: +14%, with 256 blocks.
  - **The best draft length depends on concurrency and context:**
    - B70: k=4 won at c1, k=3 at c4, k=2 at c16 (+11%, because more streams fit).
    - B390 at 128K: 1 draft ran 29.6 tok/s vs 15.5 for 3 drafts, although 3 drafts won at short context.
    - Sweep the draft length per workload.
  - **Some MTP heads are weak beyond depth 1.** Ornith-1.5 accepted ~14% at depth 2, so its best was one draft. Measure acceptance per depth.
  - **On bandwidth-poor devices or hard prompts, speculation can lose:**
    - Apple M4: 6.35 → 3.25 tok/s with 3 MTP drafts.
    - llama.cpp MTP on hard prompts: 36.7 vs 45.4 without it.
  - **Verify must use decode-style attention.** Sending k-query verifies to the prefill kernel made step time grow 3.5 ms per 1K tokens of context (47 → 104 ms at 16K). Running each verify row as a decode query: SGLang B70 c1 went 75.7 (vLLM) → 82.6 tok/s.
  - **Keep sampling on the GPU.** A CPU sampler added about 3 ms per step: +10% c1 on B390 when moved to the GPU.
- **[G] Use fewer bytes per weight when bandwidth-bound.** Pick a quant format the hardware decodes natively. On an RTX 3090, AWQ-INT4 beat FP8 because Ampere has no FP8 units.
- **[G] Kernel thread counts and split-K tuned for one card are wrong for another.**
  - B70: 4096 → 1024 threads took code c1 from 48.5 to 56.9.
  - B390: 256 threads was a small win over defaults copied from a larger card.
- **[G] Under graphs, fusing small kernels rarely helps.** Three separate fusion attempts on B390 (fused GEMV, shared-expert fusion, fold attention) were correct and gave 0% gain. The time is inside the big kernels.
- **[G] KV cache dtype is a trade.**
  - FP8 KV halves memory, but halved attention throughput on one flash-attention kernel (39 vs 69–74 TFLOPS). Dequantizing blocks to fp16 with an LSE merge recovered it: 128K prefill 760 → 1,059 tok/s.
  - On a model with KV in only 16 of 64 layers, q8_0 KV went from 45.4 to 27.0 tok/s on llama.cpp.
- **[G] On Mesa RADV, `GGML_VK_ALLOW_GRAPHICS_QUEUE=1` is a free decode win, and it scales with dispatch count.** By default `ggml-vulkan` hunts for a compute queue family with no graphics support (`graphics_flag = eGraphics`); setting this env var zeroes that flag, so it accepts the graphics+compute family. The upstream comment says avoiding the graphics queue "can increase performance on RADV", but on RDNA4 the opposite held.
  - **MoE gains ~3× more than dense**, because 8-of-N expert gathers make far more tiny dispatches per step:
    - Qwen3.6-35B-A3B Q2_K (256 experts, top-8, 40 layers, 12.3 GiB): c1 decode 95.3/95.7 → **109.9 tok/s (+15.1%)** at short ctx; **81.8 → 93.4 (+14.1%)** at 15.8K ctx. Greedy equivalence 3/3 identical, TTFT and prefill unchanged, needle retrieved.
    - LFM3-1.7B Q4_K_M dense: +3.8–4.6% (see below).
  - RX 9060 XT (gfx1200), llama.cpp Vulkan, 64K ctx, 3 lanes resident in a router: c1 decode 180.1 / 179.7 → **186.9–188.2 tok/s (+3.8–4.6%)**, TTFT 22.8 → 21.4 ms. Prefill and long-context retrieval unchanged.
  - It is an environment variable, not a flag: put it in the systemd unit (`Environment=`) or the container env. Revert by deleting one line.
  - Measure it in the *production* topology (concurrency, ctx, resident models). The single-model 32K harness overstated the win here (+5.0% vs +3.8–4.6%).
- **[G] On MoE, the LM head is often the largest single item in the per-token read — check it before blaming the experts.** A Q2_K MoE routinely ships a Q6_K/Q8_0 `output.weight`; at 248K vocab × 2048 hidden that is 400–515 MiB read *every token*, 31–40% of the budget for ~1.5% of the parameters.
  - Measured, not projected: requantizing only the head to Q4_K on Qwen3.6-35B-A3B gave **+4.0%** (Q6_K 398→273 MiB, 109.9→114.3 tok/s) and **+15.5%** on the Q2_K_L variant (Q8_0 515→273 MiB, 99.9→115.4 tok/s, though that run also flattened the mixed quant).
  - Byte-accounting projections over-predict here. Saving 125 MiB predicted +9.7%, delivered +4.0% (~0.4× scaling), because the head matmul is not purely bandwidth-bound at batch 1.
  - `llama-quantize --allow-requantize --output-tensor-type q4_K in.gguf out.gguf Q2_K` is the tool. **Warning:** the target type flattens a mixed-precision source (Q2_K_L's Q3_K/Q8_0 tensors get requantized too) — preserve the mix with `--tensor-type-file` if quality matters.
- **Decode speed tracks bytes read, not which weights.** Two different 35B-A3B checkpoints requantized to the same 12.2 GiB composition decoded at 114.31 vs 115.38 tok/s. Useful sanity check: if two same-size models differ a lot, suspect composition, not the model.
- **`-ot` / `--override-tensor` overrides the tensor's *buffer* (device), not its quant type.** Passing `output.weight=q4_K` fails with "Available buffer types: CPU, Vulkan0". Requantization needs `llama-quantize`, not a launch flag.
- **`GGML_VK_MAX_NODES_PER_SUBMIT`** (default 100, `ggml-vulkan.cpp` ~L4836) is the obvious MoE companion knob for submission overhead: 1000 gave 109.51 vs 109.90 — inside noise. Rejected.
- **[G] Check whether the build actually loads the MTP head.** A GGUF named `*-MTP` can still have its `blk.N.nextn.*` tensors dropped as "unused tensor ... ignoring", which silently removes speculative decoding; `--spec-type draft-mtp` then has nothing to draft from. Verify the load log before assuming MTP is available.
- **[G] Verify a GGUF's declared architecture before downloading or debugging it.** A file whose name matches can still be a superseded layout. Read the header only (range-fetch the first 32 MB, parse `general.architecture` + `block_count` + tensor count) instead of pulling the whole checkpoint.
  - `Inkling-2-Mini` on HF declares `inkling2_loop` with `block_count = 24` (24 physical blocks, 744 tensors). A pre-release copy declared `inkling2` with `block_count = 48` while shipping only 24 blocks, so the loader demanded `blk.24.*` and died with "tensor not found".
  - `--override-kv general.architecture=inkling2_loop` cannot rescue it: the KV prefix follows the declared arch, so every `inkling2_loop.*` key then reads as missing.
- **[G] Looped architectures re-read their weights per pass, so per-token bytes are not the parameter count.** Inkling 2 Mini: 24 blocks, 12 of them (6–17) run 3× = 48 applications. Per-token read = 3.61 GiB (experts 1.62 + dense 1.64 + head 0.35), giving a 73 tok/s bandwidth ceiling at 284 GB/s — not the ~211 a 26B/3.4B-A MoE label suggests.
- **[G] Immature kernels dominate on a new arch; the bandwidth ceiling is not the binding constraint.** Inkling 2 Mini IQ3_XXS, fully VRAM-resident, measured **28.4 tok/s decode / 239 tok/s prefill** — 39% of the decode ceiling and ~8% of the prefill compute ceiling. Custom relative attention, `situ` activation, `qk_clip` and shortconv have no tuned Vulkan path yet, so no launch flag closes this gap.
- **[G] Read the chat template for the real reasoning knob; `enable_thinking` is often not it.** Inkling 2 Mini takes `reasoning_effort` (`none`/`minimal`/`low`/`medium`, default 0.9). Passing `enable_thinking: false` is silently ignored and the trace is emitted into `content` instead of `reasoning_content`. Even `reasoning_effort: none` still reasons (~250 chars) — the vendor documents that minimum effort does not disable reasoning.
- **[G] A model larger than VRAM works fine if the expert tensors live in system RAM — never stream them from disk.** `-ncmoe N` keeps the MoE weights of the first N layers in CPU buffers (RAM, computed by CPU); everything else stays on the GPU.
  - Qwen3-Next-80B-A3B IQ1_S, 21.32 GiB / 48 layers / 512 experts top-10, 20.11 GiB of it experts, on a 16 GiB card + 31 GiB RAM: **-ncmoe 22 → 33.0 tok/s decode, 440 tok/s prefill @8K**, 15.6 GiB VRAM + 9.6 GiB RAM. Load 88 s.
  - Budget the split from per-layer expert bytes, not guesses: ~429 MiB experts per layer. `-ncmoe 20` OOM-killed (16.9 GiB demanded of a 15.92 GiB card); `-ncmoe 24` fell to 30.9 tok/s. Optimum is the largest N that still fits.
  - **Disk streaming is a trap.** The CPU half reads 184 MiB per token at `-ncmoe 22`. From USB3 SSD (213 MB/s) that is 907 ms/token → **1.1 tok/s**; from a USB2 port (46 MB/s) → 0.24 tok/s. RAM-resident measures 30.3 ms/token. Let the page cache hold the expert tensors (default mmap) and size RAM to fit them; `--no-mmap` only changes load behaviour.
  - IQ1_S-class quants (1.5–1.6 bpw) are fast but not free: the 80B answered the bat-and-ball question 0.10 (wrong) where a 35B-A3B at Q2_K answered 0.05 (right). Same-prompt control, different models — a signal, not proof.
- **[G] Model selection on a bandwidth-bound card: active params set speed, total params set quality, fit decides viability.** Calibrated on RX 9060 XT (284 GB/s, ~13.3 GiB usable VRAM), Vulkan, c1:
  | class | example | B/token | ceiling | measured | % of ceiling | prefill @8K |
  |---|---|---|---|---|---|---|
  | A1B MoE @Q4 | LFM2.5-8B-A1B 5.16 GB | 0.90 | 316 | **220.6** | 70% | **4,415** |
  | A3B MoE @Q2 | Qwen3.6-35B-A3B 12.2 GB | 1.12 | 253 | 114.3 | 45% | 2,057 |
  | A3B MoE + RAM split | Qwen3-Next-80B IQ1_S | 1.60 | 165 | 33.0 | 20% | 440 |
  | looped 26B | Inkling-2-Mini IQ3_XXS | 3.61 | 73 | 28.4 | 39% | 239 |
  - Two factors stack: an A1B reads less per token *and* hits 70% of its ceiling vs 45% for A3B (fewer, larger kernels and fewer tiny expert dispatches).
  - **Prefill scales far more than decode** — 4,415 vs 2,057 vs 239 tok/s. For agentic or long-context work, pick on prefill, not decode.
  - Budget: ~13.3 GiB usable means one A1B at Q4+ (5–8 GiB) or one A3B at Q2/Q3 (11–13 GiB). Nothing bigger fits without a RAM split, and a RAM split costs 3–4× decode.
- **Check arch support before downloading.** This build registers 181 arches but only has a `bitnet` path for ternary weights — `Ternary-Bonsai-*` GGUFs need a fork. A repo's popularity says nothing about whether your runtime can load it.
- **[G] Some reasoning models have no off switch.** LFM2.5 templates expose only `preserve_thinking` (default false) — no `enable_thinking` or `reasoning_effort` — so the trace is emitted into `content` on every request. Budget tokens for it; it does not degrade throughput (205 tok/s sustained with thinking on).
- **MTP on hybrid Qwen (`qwen35moe`) — the biggest single lever found on this card.** The build registers `--spec-type draft-mtp` and loads `nextn` tensors only when `params.ctx_type == LLAMA_CONTEXT_TYPE_MTP` (see `mtp_on_hybrid_qwen` in `src/llama-model.cpp` ~L3329, covering QWEN3NEXT / QWEN35 / QWEN35MOE / BAILINGMOE3). Without the flag the whole `blk.N` MTP block is dropped with 20 "unused tensor" warnings and the model runs ~30% slower. Measured on Cyber-Tiel-35B-A3B IQ3_XXS (Vulkan, gfxq, c1):
  | config | decode | notes |
  |---|---|---|
  | no `--spec-type` | 91.75 | 20 unused tensors, MTP block discarded |
  | `draft-mtp`, n-max 3 | 112.38 | +22.5% |
  | `draft-mtp`, **n-max 2** | **118.91** | **+29.6%** — Vulkan prefers 2, matches the ROCm/Vulkan split |
  - **Always grep the server log for "unused tensor" after loading a `*-MTP` GGUF.** Zero is the pass condition; a dropped MTP block is silent apart from those warnings and costs a third of decode speed.
  - **MTP costs VRAM for the draft context**, so it shrinks the usable context: 32K works without MTP, 16K and 20K are stable with it, 24K dies (15.76 GiB > card). 16K+MTP (118.91) beats 32K-no-MTP (91.75) — for coding, take the speed.
  - MTP preserved correctness: identical bugfix answer, needle found at 15K, 1,046-token generation at 117 tok/s with no refusal.
- **[G] Over-reasoning is a hard disqualifier for agentic coding.** Measured on the same one-line bugfix task (temp 0): Qwen3.6-35B-A3B with thinking on burned 4,000 tokens, `finish=length`, 10,645 chars of reasoning, **and returned empty content**; with thinking off it answered in 102 tokens but **returned the function unchanged** and named the wrong bug. A model that cannot answer a trivial fix within 4K tokens, or answers it wrong when told not to think, is unusable in an agent loop regardless of its benchmark score. Always test both reasoning modes, and check whether the fix is actually present in the output rather than trusting the prose.
- **[G] Benchmark decode at the context depth you will actually use — the ranking changes completely.** Short-context tok/s is the default in every harness and it is the wrong number for agentic work. Measured on this card at 32K ctx, same prompt, varying depth:

  | model | 0 ctx | 2K | 5K | 9K | 15K | arch |
  |---|---|---|---|---|---|---|
  | LFM2.5-24B-A2B | 106.4 | 61.1 | 47.2 | **39.6** | 29.4 | hybrid (conv+attn) |
  | Cyber-Tiel-35B-A3B | 62.9 | 38.2 | 28.5 | **25.3** | — | full attention |
  | Qwen3-Coder-30B-A3B | 67.6 | 37.5 | 18.5 | **11.0** | 6.0 | full attention |

  - Decode cost scales with context because attention reads the KV cache every token. A model can top the short-context bench and be 6× slower at 9K.
  - **Hybrid attention is what buys long-context speed**, not parameter count: LFM2.5 holds 39.6 tok/s at 9K where the full-attention coder is at 11.0.
  - A purpose-built coder is not automatically the right agentic pick — Qwen3-Coder-30B-A3B lost to both generalists at every depth past 2K despite being the only actual coder model tested.
  - Practical rule: measure at the real preamble depth. A Hermes agent preamble is ~24K tokens, so 0-context numbers say nothing.

- **[G] Forced reasoning traces are a wall-clock tax, not a token tax.** LFM2.5-24B emits ~4,600 chars (~1,100 tokens) of `reasoning_content` on every request even with `chat_template_kwargs={"enable_thinking": false}` — the flag is accepted and ignored. At 45 tok/s that is ~24 s of overhead per turn before the answer starts. Cyber-Tiel with the same flag emits **0** reasoning chars. For agentic loops where turns are frequent and answers short, the no-reasoning model wins wall-clock by ~16× (1.8 s vs ~29 s on the same bugfix at 24K context) even though it has lower raw tok/s.
  - Budget `max_tokens` ≥1,200 for any model with a forced trace, or short answers arrive truncated (`finish=length`, empty content).

- **[G] Launch GPU servers under `systemd-run --user`, never as a background shell job.** A llama-server started from a background terminal process sits in a memory-limited cgroup and is **SIGKILLed (exit −9) mid-prefill** — it looks exactly like a VRAM OOM but VRAM is never the limit. Symptom: the log shows the full prompt being processed (`prompt processing ... progress = 0.98`) and then the process dies with no error line. Use `systemd-run --user --unit=<name> --collect` so the server is outside that cgroup.

- **[G] `~/.local/lib` shadows bundled shared libraries — always set `LD_LIBRARY_PATH` to the build's own bin dir.** A stale `/home/mo/.local/lib/libmtmd.so.0` took precedence over the one shipped with a downloaded llama.cpp release, producing `undefined symbol: mtmd_helper_init_opt_default` even though `nm -D libmtmd.so` in the release dir *does* export that symbol. Diagnose with `LD_DEBUG=libs ./llama-server --version 2>&1 | grep mtmd` — it prints the exact `trying file=` path. This is an environment fault, not a bad build; two different releases failed identically before the cause was found.

- **[G] Rejected on RX 9060 XT / llama.cpp Vulkan** (do not re-run without a new reason): ROCm/HIP build (+21% prefill, −12.3% decode on dense; −33% decode on MoE), `--flash-attn off` (−34% to −48% prefill, +1 GiB VRAM), q8_0 KV (−1% to −6% for 0.17 GiB), larger ubatch (`-b 4096 -ub 2048`, `-b 2048 -ub 1024`: −2% to −19% prefill), `--poll 100`, `-t 10 -tb 10`, `GGML_VK_FORCE_MMVQ=1`, `GGML_VK_FORCE_STREAM_K=1`, `GGML_VK_MAX_NODES_PER_SUBMIT=1000` (all inside noise).

## Concurrency and memory

- **[G] For hybrid SSM/GDN/Mamba models, state slots and page size cap concurrency, not KV tokens.**
  - SGLang refused to schedule more than 1 request until `--max-mamba-cache-size` was raised.
  - Keeping vLLM's exact 1,600-token block instead of rounding to 2,048 raised c16 from 10 to 14 streams, +17% aggregate.
- **[G] Size the KV pool to N × context deliberately, and prove it with a concurrent full-length soak.** B390: 264K → 1.05M tokens (4 × 256K); the soak found 4/4 needles at a 36.8 GiB peak.
- **[G] Enable prefix caching explicitly** and confirm `cached_tokens` > 0. Some engines disable it silently for hybrid models.
  - 66K-token turn-2 TTFT: 36 s → 0.45 s.
  - 32K-token turn-2 TTFT: 29 s → 0.95 s.
- **[G] Memory outside the framework allocator causes OOMs.** Examples: a library scratchpad, a new primitive per shape, allocator fragmentation. Route scratchpads through the allocator, pad shapes to a few buckets, and use `expandable_segments:True`.
- **[G] Leave headroom.** Over-allocating device memory on Arc livelocked the machine; keep ≥1.5 GB free. vLLM on unified memory checks `gpu_memory_utilization` against free *host* RAM.

## Prefill

- **[G] Chunk size trades prefill throughput against decode stalls for other users.**
  - B70: 8,192 → 2,048 cut the worst stall from 7.1 s to 1.95 s for −4% decode; 4,096 was the compromise.
  - B390: 1,024 → 4,096 combined with INT8 GEMMs was +50% at 32K.
- **[G] Swap in a faster attention library before writing one.**
  - oneDNN fused SDPA: +7–18% over FA2 at 4K–254K.
  - A hand-written flash attention reached only 48 vs 61 TFLOPS.
- **[G] Int8/fp8 prefill GEMMs, a labelled lossy trade.** In a Hadamard-rotated domain, per-row scales suffice. All linears ran 1.89× faster with NLL +0.17% and top-1 agreement 97.2%; decode stayed bit-exact. Prefill is often compute bound, so this pays.
- **[G] Grouped MoE GEMMs: avoid padding cliffs and reuse decoded weights.**
  - Intermediate block sizes for M = 17–48 rows: −5%.
  - A 64-row M-block, which halves weight decode per row: +7% end-to-end prefill on B390, bit-exact.
  - An NT=2 tile fix: +22% at c16 on B70.
- **[G] Profile by stage first.** In one 32K prefill, GEMMs were 40% and already at the int8 ceiling, so further GEMM work was pointless.

## Kernel work (after config levers plateau)

- Write a bit-exact or tight-tolerance test against the old kernel at every row count M you serve.
  - A "−4%" kernel once produced wrong outputs that a two-path test missed.
  - A 4-level lossless check: weights bit-identical → each layer vs fp64 → graph vs eager → model KL.
- Read the ISA. On B70, stride-3 register regions turned into per-element moves; making them planar took the LM head from 4.05 to 1.72 ms.
- Check memory-model fences on new GPU generations. Split-K partial stores on Xe3 needed L1-uncached stores plus a cache-clean fence. Without them, results were silently wrong at some M.
- Measured and rejected on Intel Xe (try with care elsewhere):
  - fused single-kernel linear (serialized tail);
  - software pipelining or prefetch (register spills, M=16 39 → 86 ms);
  - lookup-table codebooks (4× slower than ALU decode);
  - LSC prefetch (noise);
  - async scheduling (0%).
