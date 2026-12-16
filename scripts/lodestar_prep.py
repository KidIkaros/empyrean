#!/usr/bin/env python3
"""lodestar_prep.py -- prepare a StartLux-Decision checkpoint for radiance's readout conversion.

StartLux reads the answer letters' logits from the standard LM head; radiance's readout arch runs
a 255-row readout gemm against the last token's final-norm row (arch/common/rad_block_readout.h).
The letter readout IS that gemm with the LM head's letter rows as its weight, so this script:

  1. extracts the 26 letter rows (decision_config.json's letter_token_ids, in order) from the
     checkpoint's LM head -- lm_head.weight, or the tied embedding when the config ties them --
     into rows 0..25 of a [255, hidden] bf16 matrix, zeros elsewhere;
  2. writes it as readout.safetensors (one tensor, `weight`) beside the checkpoint;
  3. rewrites decision_config.json into the schema rad-convert validates (the original is kept as
     decision_config.startlux.json): attention_mode noncausal_full_attention (the readout plugin's
     full attention over the prompt is the release's bidirectional prompt attention), the 255 codes
     with A..Z first, temperature 1.0 -- the per-type temperatures live in the server's lodestar
     adapter, which re-tempers in the answer exactly as the reference readout.py does.

Idempotent; refuses a checkpoint whose letter rows are already written.
"""
import json
import shutil
import sys
from pathlib import Path

import torch
from safetensors import safe_open
from safetensors.torch import save_file


def main() -> int:
    d = Path(sys.argv[1] if len(sys.argv) > 1 else
             "/media/mo/BUENO/ark/llm/StartLux-Decision-v1.1-2B-Instant")
    dc_path = d / "decision_config.json"
    dc = json.loads(dc_path.read_text())
    if dc.get("format") != "lodestar-letter-readout-v1":
        print(f"format is {dc.get('format')!r}, not lodestar-letter-readout-v1 -- nothing to do")
        return 1
    letter_ids = dc.get("letter_token_ids")
    if not isinstance(letter_ids, list) or len(letter_ids) != 26:
        print(f"letter_token_ids is not 26 ids: {letter_ids!r}")
        return 1

    cfg = json.loads((d / "config.json").read_text())
    tied = bool(cfg.get("tie_word_embeddings", False))

    # find the LM head across the checkpoint's shards
    index_path = d / "model.safetensors.index.json"
    shards = sorted(d.glob("model*.safetensors"))
    shards = [s for s in shards if s.name != "readout.safetensors"]
    want = None if tied else "lm_head.weight"
    embed = None
    head = None
    head_shard = None
    for s in shards:
        with safe_open(str(s), framework="pt") as f:
            keys = list(f.keys())
            for k in keys:
                if k.endswith("embed_tokens.weight") and embed is None:
                    embed = (s, k)
                if want and k.endswith("lm_head.weight"):
                    head = (s, k)
    src = head or embed
    if src is None:
        print("no lm_head.weight or embed_tokens.weight found in the checkpoint")
        return 1
    if head is None:
        print(f"tie_word_embeddings={tied}: reading letter rows from the tied embedding {src[1]}")
    shard_path, key = src
    with safe_open(str(shard_path), framework="pt") as f:
        mat = f.get_tensor(key)
    print(f"head source: {key} in {shard_path.name}, shape {tuple(mat.shape)}, dtype {mat.dtype}")

    hidden = mat.shape[1]
    rows = mat[letter_ids].to(torch.bfloat16)  # [26, hidden], in letter order A..Z
    weight = torch.zeros(255, hidden, dtype=torch.bfloat16)
    weight[:26] = rows

    out = d / "readout.safetensors"
    if out.exists():
        print(f"{out} already exists -- refusing to overwrite")
        return 1
    save_file({"weight": weight.contiguous()}, str(out))
    print(f"wrote {out} ({out.stat().st_size / 1048576:.1f} MiB): rows 0-25 the letters, zeros after")

    # rewrite decision_config.json, original preserved
    orig = d / "decision_config.startlux.json"
    if not orig.exists():
        shutil.copy2(dc_path, orig)
    letters = [chr(ord("A") + i) for i in range(26)]
    fillers = [f"x{i:03d}" for i in range(26, 255)]
    converted = {
        "attention_mode": "noncausal_full_attention",
        "pooling": "last",
        "codes": letters + fillers,
        "temperature": 1.0,
        "readout_dtype": "float32",
        "prompt_format": "lodestar-v1",
        "_provenance": "rewritten by lodestar_prep.py from lodestar-letter-readout-v1; "
                       "original at decision_config.startlux.json",
    }
    dc_path.write_text(json.dumps(converted, indent=2))
    print(f"rewrote {dc_path}: 255 codes (A-Z first), temperature 1.0, noncausal_full_attention")
    return 0


if __name__ == "__main__":
    sys.exit(main())
