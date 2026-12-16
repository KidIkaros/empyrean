# ark curation proposal — trusted few per purpose

**status: DRAFT for your sign-off. nothing here has been deleted or moved.**
the ark was well-built for its original purpose — one weight set per model, best
quant that runs under Strata/Vulkan, byte-verified. what changed is the meaning:
radiance is now the primary runtime, so the ark shifts from "runnable archive"
to "source material + insurance." this proposal is about what earns shelf space
in that world.

## the correction to what you suspected

you expected many duplicate quants. actually the ark has almost none — you already
curated quants. the real redundancy is **editions**: multiple uncensored/abliterated/
heretic treatments of the same base model that all do the same job. that is where
the trimming decision lives.

## LLM shelf — the crowded one

**the qwen3.8-27B crowd — 4 editions, 39.6 GB + one LoRA:**

| edition | size | character |
|---|---|---|
| Bucoid heretic ara-iq4xs-mtp | 14G | heretic method, MTP head — technically most interesting |
| Huihui abliterated GSQ-RCO IQ3_S-mtp | 12G | abliteration + MTP, smaller |
| HauhauCS uncensored-aggressive IQ3_M | 13G | aggressive de-refusal, no MTP |
| pi-adapted | 630M | a LoRA adapter, not a model — keep regardless, it's tiny and unique |

**proposal: keep Bucoid heretic as THE qwen38 insurance gguf** (heretic is the
newer method, MTP head is real value, iq4xs is the best quant of the three).
the other two full editions are the dedupe candidates — 25 GB reclaimable.
BUT: the real uncensored-qwen38 answer is a .rad conversion anyway, so ask
yourself whether any gguf here gets used again — if yes, keep exactly one.

**gemma shelf — NOT actually duplicates:**
- gemma-4-E4B-it (15G) — base, insurance — keep
- groxaxo gemma-4-**26B-A4B** abliterated (13G) — this is a DIFFERENT, bigger
  MoE model, not an E4B. keep or drop on its own merits — do you use a 26B gemma MoE?
- HauhauCS E4B-uncensored Q4_K_M (5G) — small, the uncensored E4B — keep

**the rest of LLM:** mostly fine. small-model orig+gguf doubles (d1-2B, LFM3):
the orig is conversion stock, the gguf is strata-runnable. since radiance is the
focus, the ggufs are the weaker copies — but they're small (2 GB each). low priority.

**monsters — DeepSeek 251G + GLM 156G + Flash-Next 93.6G = 500 GB of the drive:**
honest status: strata-only assets today, not convertible to radiance on this box
(bf16 originals are 300-500 GB downloads, and radiance archs refuse their gguf
quants — measured). the changlang1 deepseek prebuilt .rad exists but is aligned,
not abliterated. **the question only you can answer: is 500 GB of insurance you
cannot run on your primary runtime worth its shelf?** the magnets.txt means you
could re-fetch if the world burns. my recommendation: keep DeepSeek only if
strata stays in your life; otherwise this is the single biggest reclaim on the table.
nothing happens without your explicit yes.

## image — the empty shelf (build-out, not curation)

prebuilt .rad candidates found tonight: krea-2 (StillDeadcode), ideogram-4.6 (eniga),
qwen-image-2.1-uncensored (rkcth — 2 variants). pick ONE to start; i recommend the
rkcth uncensored qwen-image since it matches your stated preference and qwen-image
arch support exists in the plugin ecosystem. needs fit-check before download.

## video — 190 GB, not duplicates after all

checked: h3/ is numbered archive chunks (137G), MiniMax-H3/ is a diffusers-layout
tree (54G) — different packaging, possibly different content. NOT a simple dedupe.
honest flag: no radiance serving path for either today (ltx2 plugin exists but
these aren't ltx2). they're strata/future assets — keep as insurance if video
matters to your work, since re-fetching 190 GB is the expensive scenario.

## audio/asr — healthy

kokoro + whisper + tonight's ming3-tts .rad. no action.

## what your yes/no decides

| decision | reclaim |
|---|---|
| drop HauhauCS + Huihui qwen38 editions (keep Bucoid) | 25 GB |
| drop the three monsters | 500 GB |
| drop small-model gguf doubles | ~4 GB |
| drop groxaxo gemma-26B if unused | 13 GB |

total possible: ~540 GB — but the point is not space (BUENO is the archive drive
and archiving is its job). the point is the trusted-few library you can actually
navigate. say what stays and I'll write the exact move/delete list for final approval.
