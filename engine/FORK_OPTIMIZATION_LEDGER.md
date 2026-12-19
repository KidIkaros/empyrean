# Radiance Fork Optimization Ledger (`fork/rx9060xt-opt`)

**Target Hardware:** AMD Radeon RX 9060 XT (`16 GiB` VRAM, `gfx1200`, 16 WGPs / 32 CUs, `284.08 GB/s` D2D copy bandwidth)
**Base Revision:** `v2.9.0` (`acd90986`)
**Priority Models (`64K` context):**
- `gemma4-e4b-w4a8.rad` (`kv-cache-dtype: i8`, `max-model-len: 65536`)
- `qwen3.8-27b-iq3r-s-v4.rad` (`kv-cache-dtype: i4r`, `vision-tower-placement: ram`, `max-model-len: 65536`, DFlash2 depth-7)

*(Note: `deploy/rx9060xt/gpt-oss-20b-highctx.yaml` was removed and `scripts/rx9060xt-serve.sh` updated to drop `gptoss` per user priority so `deploy/rx9060xt/` focuses exclusively on the active presets above.)*

---

## 1. Accepted Fork Commits & Runtime Tuning

| Revision | Scope | Change |
| :--- | :--- | :--- |
| `0be789c3` | `libr4d` | Add 16-WGP zero-idle-wave `decode1` window attention kernel |
| `175eb7fe` | `libr4d` | Guard `wide_k` threshold at `N >= 3072` on 16-WGP RDNA4 (`r4d_is_wgp16()`) |
| `c811b70a` | `tools` | Size layout-packed `w4a8`/`w8a8` scale buffers to `4B/elem` in `rad-tune` |
| `64f7db06` | `deploy(rx9060xt)` | Add high-context presets, serve wrapper, initial `.tune` cache, and ledger |
| `9c011471` | `libr4d/r4d_gemm_wa8_nt_m64.hip` | Extend `SK == 1` zero-LDS direct-write fast path to 4-bit (`Bits == 4`) and set `smem = (SK == 1) ? 0 : ...` in `r4d_gemm_w4a8_impl` and `gemm_w8a8_m64_impl` |
| `93dc22b7` | `libr4d/r4d_gemm_iqr.hip` | Dispatch `KW = 2` (`R4D_IQR_M16(2u)`) in `m16_launch` when `r4d_is_wgp16() && ((go && N >= 8192u) || N >= 16384u)` (halves LDS on wide/gated tiles, e.g. `34816x5120 M=8` cold `--perfiqr`: `280.0 -> 270.8 us`, `239.3 -> 247.3 GB/s`) |
| `9b5c9acf` | `libr4d/r4d_attn_paged_window.hip` | Cap `pairs < kTinfoMax` split budget via `r4d_is_wgp16() ? 64 : kPartBudget` (32 splits = 64 WGs on 16 WGPs for `kv_heads=2`) |
| Deploy commit | `deploy/rx9060xt/gfx1200-x1-AMD_Radeon_RX_9060_XT.tune`, `scripts/rx9060xt-serve.sh` | Replace 6 L3-warm high-split-K `M=8` overrides (`sk=10,16,20`) with cold-VRAM low-SK/zero-LDS settings: `gemm_w4a8_nt_m64` (`K=2560,N=20480 -> mb=1,npw=1,nt=1,sk=1,wv=4`; `K=10240,N=2560 -> mb=0,npw=1,nt=0,sk=4,wv=2`) and `gemm_w8a8_nt_m64` (`K=2560,N={4096,6144,20480} -> mb=1,npw=1,nt=1,sk=1,wv=4`; `K=10240,N=2560 -> mb=0,npw=1,nt=0,sk=4,wv=2`); drop `gptoss` from `rx9060xt-serve.sh` and remove `gpt-oss-20b-highctx.yaml` |

All 16-WGP (`gfx1200`) heuristics remain gated behind `r4d_is_wgp16()` (`multiProcessorCount <= 16`) so 32-WGP `gfx1201` GPUs are unaffected.

---

## 2. Rejected Levers

| Lever | Reason Rejected |
| :--- | :--- |
| `KW = 8` in `iqr_m16_kernel` | Regressed gated `34816x5120 M=8` (`280.0 -> 455.4 us`, occupancy `5 -> 4`) |
| `KW = 2` on `N = 5120` in `iqr_m16_kernel` | Regressed `5120x17408 M=8` (`154.3 -> 160.8 us`) |
| `RADIANCE_TUNE="attn_paged:splits={16,32,64}"` on `qwen3.8-27b` | Default adaptive `r4d_decode_splits()` (`splits=0`) beat all fixed overrides at both `0K` and `64K` |
| `r4d_attn_paged_window.hip` `budget = 32` / `budget = 96` | Single-run `64K` `gemma4-e4b` U-curve: `budget=32` `48.5 tok/s`, `budget=96` `52.2 tok/s`, `budget=192` `49.9 tok/s` — all lost to `budget=64` (`54.7 tok/s`) |

---

## 3. Final `0K–64K` `diagnose` Benchmarks (3-Run Medians on `9b5c9acf`)

### `gemma4-e4b-w4a8` (`i8`, `4058 / 16214 / 32443 / 63867` tok)
- **Category decode (6 runs each):** `code 74.4`, `reasoning 74.2`, `prose 74.5`, `json 74.2`, `file_edit 73.7`, `summarization 72.5 tok/s`

| Context | Final (`9b5c9acf`) | Prior Sprint | Base `v2.9.0` (`acd90986`) | Final vs Base / Notes |
| :--- | :--- | :--- | :--- | :--- |
| `conc=1` (`0K`) | **`74.2 tok/s`** (`13.5 ms/step`, range `73.8–74.3`, `1% low 69`) | `73.7 tok/s` | `70.4 tok/s` | **`+5.4%`** |
| `4K` (`4058`) | **`71.4 tok/s`** (`14.0 ms/step`, range `71.4–71.5`, prefill `7.56e+03 tok/s`) | `70.4 tok/s` | `63.4 tok/s` | **`+12.6%`** |
| `16K` (`16214`) | **`66.9 tok/s`** (`14.9 ms/step`, range `66.7–66.9`, prefill `6.37e+03 tok/s`) | `64.6 tok/s` | `58.7 tok/s` | **`+14.0%`** |
| `32K` (`32443`) | **`62.9 tok/s`** (`15.9 ms/step`, range `62.9–63`, prefill `5.26e+03 tok/s`) | `59.0 tok/s` | `54.3 tok/s` | **`+15.8%`** |
| `64K` (`63867`) | **`55.8 tok/s`** (`17.9 ms/step`, range `55.4–55.9`, prefill `3.91e+03 tok/s`, chunk p50 `416 ms`) | `50.3 tok/s` | `47.2 tok/s` | **`+10.9%` vs prior / `+18.2%` vs base** |

### `qwen3.8-27b-iq3r-s-v4` (`i4r`, DFlash2 depth-7, `4053 / 16221 / 32434 / 63860` tok)
- **Category decode (6 runs each):** `code 52.8 tok/s (50.3 ms/step)`, `reasoning 62.4 tok/s (50.4 ms/step)`, `prose 49.6 tok/s (50.4 ms/step)`, `json 64.6 tok/s (50.6 ms/step)`, `file_edit 59.6 tok/s (51.1 ms/step)`, `summarization 57.2 tok/s (51.2 ms/step)`

| Context | Final (`9b5c9acf`) | Prior Sprint | Base `v2.9.0` (`acd90986`) | Final Step Time Gain |
| :--- | :--- | :--- | :--- | :--- |
| `conc=1` (`0K`) | **`62.7 tok/s`** (`51.1 ms/step`, `3.19 tok/step`, accept `0.313`, `1% low 19.1`) | `51.9 tok/s` (`53.9 ms/step`) | `53.0 tok/s` (`51.2 ms/step`) | **`-5.2% ms/step`** vs prior |
| `4K` (`4053`) | **`55.5 tok/s`** (`51.4 ms/step`, prefill `1.60e+03 tok/s`) | `54.5 ms/step` | — | **`-5.7% ms/step`** vs prior |
| `16K` (`16221`) | **`61.5 tok/s`** (`53.5 ms/step`, prefill `1.50e+03 tok/s`) | `55.8 ms/step` | — | **`-4.1% ms/step`** vs prior |
| `32K` (`32434`) | **`63.2 tok/s`** (`55.0 ms/step`, prefill `1.38e+03 tok/s`) | `57.6 ms/step` | — | **`-4.5% ms/step`** vs prior |
| `64K` (`63860`) | **`63.3 tok/s`** (`58.2 ms/step`, range `58.1–58.4 ms/step`, prefill `1.21e+03 tok/s`) | `48.8 tok/s` (`61.4 ms/step`) | `51.1 tok/s` (`58.9 ms/step`) | **`-5.2% ms/step`** (`+29.7% tok/s`) vs prior |

---

## 4. Verification Summary (`9b5c9acf` + Final `.tune`)

- `ctest --test-dir build -L '^fast$' -j8 --output-on-failure`: **`177/177` passed** (`39.54 s`).
- `rad-kbench --no-ref --kernels libr4d:libgeneric:libref --fixture data/kernels.rkb`: **`794/794` passed**, `0` failed, `0` skipped, `0` diverged, `0` capped, worst `rel_l2 = 4.270e-03` (`52.38 s`).
- `rad-kbench --no-ref --kernels libr4d:libgeneric:libref --fixture data/kernels_moe.rkb`: **`691/691` passed**, `0` failed, `0` skipped, `0` diverged, `0` capped, worst `rel_l2 = 4.362e-03` (`78.22 s`).
- `autodiagnose` (`gemma4-e4b-w4a8`): **`4/4` checks passed** (`greedy_determinism` `16` identical, `op_repeat` `256` repeated / `0` differed / `75` skipped over copy cap, `op_oracle` `64` checked vs `libref` / `0` mismatched / `27` without reference, `prefix_cache_consistency` `8` identical).
- `autodiagnose` (`qwen3.8-27b-iq3r-s-v4`): **`4/4` checks passed** (`greedy_determinism` `16` identical, `op_repeat` `256` repeated / `0` differed / `91` skipped over copy cap, `op_oracle` `64` checked vs `libref` / `0` mismatched / `43` without reference, `prefix_cache_consistency` `8` identical).

---

## 5. Local GGUF `rad-convert` Audit

Inspected local GGUFs across external model drives (`<local-model-drive-1>` and `<local-model-drive-2>`) for direct `rad-convert` compatibility:
- `gemma-4-26B-A4B-it-UD-IQ4_XS.gguf` (`arch gemma4`, `gguf_ftype_30`, `13G`): requires a `--recipe` targeting `compressed-tensors` (bare GGUF conversion refused without recipe).
- `Huihui-Qwen3.6-35B-A3B-abliterated-ggml-model-Q2_K.gguf` (`arch qwen35moe`, `gguf_ftype_10`, `13G`): requires a `--recipe` targeting `fp8_e4m3` / `w8a8_fwht128`.
- `Qwen4-35B-A3B-Uncensored-AD-IQ3_S.gguf` (`qwen4exp`, `gguf_ftype_26`, `29G`, `ssm_out=Q8_0`, `output=Q8_0`): reaches `qwen4exp_fp8` `declare` with `--set quantization_config.quant_method=` + `--recipe`; `qwen4exp-gguf-ud-q4kxl.recipe` failed `hc` norm/mixing pair validation (`qwen4exp_fp8.cpp:1382`), and at ~`20+ GiB` exceeds the `16 GiB` all-VRAM envelope.
- `Qwen4-35B-A3B-abliterated-Mix-31G.gguf` (`qwen4exp`, `29G`): `ssm_out=Q8_0`, `output=Q6_K`.
- `Qwen4-35B-A3B-Ora-2.6bpw-00001-of-00002.gguf` (`qwen4exp`, `23G`, `ssm_out=IQ4_XS`) & `Qwen4-35B-A3B-IQ2_XXS.gguf` (`qwen4exp`, `21G`, `ssm_out=Q4_K`): refused without re-quantising `ssm_out` because `blck=256 > dv=128` heads span half a 256-element block.

### GSQ-RCO artifact class — decode wall found and fixed (2026-12-18)

`Doomertapes/Qwen4-35B-A3B-Disciplined` (2-shard GSQ-RCO IQ3_XXS-Q8 GGUF) reached further than any audited sibling and exposed the real boundary: per-layer sensitivity mixing encodes the routed experts in `iq1_m`/`iq2_s`/`iq2_xs`/`iq3_s` alongside the supported `iq2_xxs`/`iq3_xxs`, and libquant had no dequantizers for the first four — conversion died at the first expert slice (`'blk.0.ffn_down_exps.weight[0]' is stored in a form that cannot be read as f32 (iq3_s)`). Fixed by porting the four decoders from llama.cpp into `libquant/lq_ggml_dequant.cpp` (bit-exact vs the python gguf oracle on real rows). Further truths of this artifact class, all enforced or discovered during the same conversion:

- Multi-shard GGUFs have NO chaining anywhere in the reader stack — merge externally first. The merge must be *transforming* for qwen4exp: llama.cpp fuses `[qkv|gate]`, `[beta|alpha]` rows and the hc down/inject pairs (mainline `conversion/qwen4exp.py` documents the order), while the plugin reads the split names.
- `per_layer_token_embd.weight` is exported padded to a 512-row multiple; the plugin's declared geometry is the prime-sum rounded to the divisor (128) — truncate the trailing padding rows in the merged file (they are never indexed: head offsets are unpadded cumulative primes).
- Conversion recipes match LOGICAL tensor names, not physical: the pipeline explodes monolithic 3d expert tensors into per-expert `ffn_gate_up_exps.N`/`ffn_down_exps.N` and fuses qkv+gate into `ssm_inz`, alpha+beta into `ssm_ab`. Rules written against physical GGUF names silently match nothing, and an unmatched ggml-encoded linear fails declare — the catch-all `blk.*.weight` rule is load-bearing for a gguf source.
- `--plan-only` validates all of this in minutes (declare included) before the hours-long encode.
- The tokenizer pre-tokeniser name `qwen4` is not in the build's table: pass `--tokenizer tokenizer.json` (from `Qwen/Qwen4-35B-A3B`'s `tokenizer-compat/`).
- The hc mixing matrices' scale group is geometry-bound, not recipe taste: the serve test refuses `fp8_e4m3*f32[1x80]` at declare ("does not read ... encoded ... (its host kernel cannot stand in)") because this family's lowrank is 256 and the up matrix needs exactly 4 scales a row — group 64, as the production iq4r recipe encodes. The ud recipe's group=80 is correct only for Flash-Next's lowrank 320. Copying recipes across model families means re-deriving every geometry literal. `--reuse` requantises just the changed rules in minutes — but write the output to fast storage: a reuse conversion is a full byte-copy of the container, and read+write on the same USB bridge halves the bridge.

---

## 6. Agentic Concurrency, Compaction & Checkpoint Tuning (`qwen3.8-27b-highctx.yaml`)

Observed under live multi-turn `hermes` / OMH compaction:
- Default `xhigh` thinking + `reasoning_effort=high` template refusal fallback caused background compaction to emit `14,390+` tokens (`252s`), head-of-line blocking follow-up turns for `245s` when `max-num-seqs: 1`, and `checkpoint-slots: 4` produced `115` `store_full` evictions (`60,484` `hit_cut_tokens`).
- Applied fixes in `deploy/rx9060xt/qwen3.8-27b-highctx.yaml` and `scripts/rx9060xt-serve.sh`:
  - `reasoning-effort: medium`, `reasoning-effort-map: {high: medium}`, `reasoning-effort-budgets: {low: {min-tokens: 0, max-tokens: 1024}, medium: {min-tokens: 0, max-tokens: 4096}, xhigh: {min-tokens: 0, max-tokens: 8192}}`.
  - `max-num-seqs: 2` (prevents background compaction/title turns from head-of-line blocking interactive replies).
  - `checkpoint-slots: 16` with `checkpoint-dtype: bf16`.
  - Portable `${RADIANCE_RAD_DIR}` / `${RADIANCE_DEPLOY_DIR}` path expansion in `scripts/rx9060xt-serve.sh`.
