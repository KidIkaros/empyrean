#!/usr/bin/env python3
"""MTP-inclusive merge: extends the proven trunk GGUF with the blk.40/nextn
draft-head tensors, rewritten to the HuggingFace spellings the radiance qwen4exp
plugin's MTP declare resolves (the declare has no gguf-name branch -- it probes
`mtp.layers.0...` literally, and nm.ckpt is pure string formatting).

Transformations (all byte-exact at block granularity unless noted):

  renames (verbatim)     blk.40.attn_q    -> mtp.layers.0.self_attn.q_proj   ([q|gate] rows
                                             are HF-native; llama.cpp passes them through)
                         attn_k/v/output/q_norm/k_norm, router, shexp trio, indexer norms
  row splits             hc_attn/ffn_down_inject (260 rows) -> down [0,256) + inject [256,260)
                         (same fusion family as the trunk merge)
  column deinterleave    blk.40.nextn.eh_proj (4096 in, 2048 out) ->
                         mtp.fc_embedding.weight = elements [0,2048) of every row,
                         mtp.fc_hidden.weight     = elements [2048,4096) of every row
                         (llama.cpp spec: cat([fc_embedding, fc_hidden], dim=1);
                         2048 is a whole number of Q4_K 256-wide blocks per row)
  row fusion             indexer.q_proj rows then k_proj rows ->
                         mtp.layers.0.self_attn.indexer.index_qk_proj.weight (2048, 640)
                         (llama.cpp spec splits HF [:n_q] / [n_q:] -- q rows first)
  expert explosion       monolithic (in, inter, 256) Q4_K slabs -> 256 per-expert 2D tensors
                         mtp.layers.0.mlp.experts.{e}.{gate,up,down}_proj.weight
                         (expert slabs are contiguous in the ggml layout)
  lm_head duplication    output.weight bytes copied under the additional name lm_head.weight
                         (the draft head's source spelling; the 2-bit recipe re-encodes it)
  norm passthrough       norm tensors copy VERBATIM. The zero-centered-storage theory
                         was tested and DISPROVEN 2026-12-19: f32-passthrough norms are
                         consumed verbatim by the engine, and subtracting llama.cpp's +1
                         garbaged the trunk outright and zeroed MTP acceptance. Restoring
                         GGUF values fixed both (85% measured acceptance). Do not re-add
                         any subtraction here -- engine/AGENTS.md carries the full truth.

kv: inherited verbatim from the trunk merge (block_count already 40, nextn keys intact).
"""
import struct, sys, re, os
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from qwen4exp_gguf_merge import parse_header
from gguf.constants import GGMLQuantizationType, GGML_QUANT_SIZES

TRAITS = {int(t): GGML_QUANT_SIZES[t] for t in GGMLQuantizationType}
TN = {int(t): t.name for t in GGMLQuantizationType}
Q4K = int(GGMLQuantizationType.Q4_K)
BF16 = int(GGMLQuantizationType.BF16)
F32 = int(GGMLQuantizationType.F32)

def row_bytes(ne0, tt):
    bs, ts = TRAITS[tt]
    assert ne0 % bs == 0, f'row width {ne0} not a multiple of block {bs} for {TN.get(tt)}'
    return (ne0 // bs) * ts

def total_bytes(dims, tt):
    nv = 1
    for d in dims: nv *= d
    bs, ts = TRAITS[tt]
    return (nv // bs) * ts

# ---- MTP rename/copy table: gguf blk.40 name -> HF-spelled target. True = subtract-1 norm.
RENAMES = {
    'blk.40.attn_q.weight':        ('mtp.layers.0.self_attn.q_proj.weight', False),
    'blk.40.attn_k.weight':        ('mtp.layers.0.self_attn.k_proj.weight', False),
    'blk.40.attn_v.weight':        ('mtp.layers.0.self_attn.v_proj.weight', False),
    'blk.40.attn_output.weight':   ('mtp.layers.0.self_attn.o_proj.weight', False),
    'blk.40.attn_q_norm.weight':   ('mtp.layers.0.self_attn.q_norm.weight', False),
    'blk.40.attn_k_norm.weight':   ('mtp.layers.0.self_attn.k_norm.weight', False),
    'blk.40.hc_attn_up.weight':    ('mtp.layers.0.attn_hyper_connection.input_mix_weight_up.weight', False),
    'blk.40.hc_attn_norm.weight':  ('mtp.layers.0.attn_hyper_connection.hc_norm.weight', False),
    'blk.40.hc_ffn_up.weight':     ('mtp.layers.0.mlp_hyper_connection.input_mix_weight_up.weight', False),
    'blk.40.hc_ffn_norm.weight':   ('mtp.layers.0.mlp_hyper_connection.hc_norm.weight', False),
    'blk.40.ffn_gate_inp.weight':  ('mtp.layers.0.mlp.gate.weight', False),
    'blk.40.ffn_gate_inp_shexp.weight': ('mtp.layers.0.mlp.shared_expert_gate.weight', False),
    'blk.40.ffn_gate_shexp.weight': ('mtp.layers.0.mlp.shared_expert.gate_proj.weight', False),
    'blk.40.ffn_up_shexp.weight':   ('mtp.layers.0.mlp.shared_expert.up_proj.weight', False),
    'blk.40.ffn_down_shexp.weight': ('mtp.layers.0.mlp.shared_expert.down_proj.weight', False),
    'blk.40.indexer.q_norm.weight': ('mtp.layers.0.self_attn.indexer.q_layernorm.weight', False),
    'blk.40.indexer.k_norm.weight': ('mtp.layers.0.self_attn.indexer.k_layernorm.weight', False),
    'blk.40.nextn.enorm.weight':    ('mtp.pre_fc_norm_embedding.weight', False),
    'blk.40.nextn.hnorm.weight':    ('mtp.pre_fc_norm_hidden.weight', False),
    'blk.40.nextn.hc_head_down.weight': ('mtp.hyper_connection_mixer.input_mix_weight_down.weight', False),
    'blk.40.nextn.hc_head_up.weight':   ('mtp.hyper_connection_mixer.input_mix_weight_up.weight', False),
    'blk.40.nextn.hc_head_norm.weight': ('mtp.hyper_connection_mixer.hc_norm.weight', False),
}

def main():
    if len(sys.argv) != 5:
        print(f'usage: {sys.argv[0]} OUT.gguf TRUNK.gguf SHARD1.gguf SHARD2.gguf'); return 2
    out_path, trunk_path, p1, p2 = sys.argv[1:5]

    tm, tkvs, tinfos, align, tdata = parse_header(trunk_path)
    s1 = parse_header(p1)
    mm1, kvs1, infos1, align1, data1 = s1
    mm2, kvs2, infos2, align2, data2 = parse_header(p2)
    assert align == align1 == align2

    # blk.40/nextn live in shard 1 (census-verified); extents there
    ext = {}
    for nm, dims, tt, off in infos1:
        ext[nm.decode()] = (dims, tt, data1 + off, mm1)

    out_tensors = []   # (name_bytes, dims, type, producer) -- producer(mm, abs_off) or callable
    stats = Counter()

    # 1) trunk verbatim: copy every tensor from the proven trunk merge
    text = {}
    for nm, dims, tt, off in tinfos:
        text[nm] = (dims, tt, tdata + off)
    for nm, dims, tt, off in tinfos:
        nb = total_bytes(dims, tt)
        out_tensors.append((bytes(nm), dims, tt, ('copy', tm, tdata + off, nb)))
        stats['trunk'] += 1

    # 2) simple renames (with optional norm correction)
    def emit_rename(src, dst, normfix):
        dims, tt, aoff, mm = ext[src]
        nb = total_bytes(dims, tt)
        if normfix:
            assert tt == F32 and len(dims) == 1, f'{src}: normfix expects f32 1-D, got {TN.get(tt)} {dims}'
            out_tensors.append((dst.encode(), dims, tt, ('normfix', mm, aoff, nb)))
            stats['normfix'] += 1
        else:
            out_tensors.append((dst.encode(), dims, tt, ('copy', mm, aoff, nb)))
            stats['renamed'] += 1
    for src, (dst, normfix) in RENAMES.items():
        assert src in ext, f'{src} missing from shard 1'
        emit_rename(src, dst, normfix)

    # 3) hc down_inject row splits (260 rows -> down 256 + inject 4), same as trunk family
    for src, ddown, dinj in [
        ('blk.40.hc_attn_down_inject.weight',
         'mtp.layers.0.attn_hyper_connection.input_mix_weight_down.weight',
         'mtp.layers.0.attn_hyper_connection.block_inject_weight.weight'),
        ('blk.40.hc_ffn_down_inject.weight',
         'mtp.layers.0.mlp_hyper_connection.input_mix_weight_down.weight',
         'mtp.layers.0.mlp_hyper_connection.block_inject_weight.weight'),
    ]:
        dims, tt, aoff, mm = ext[src]
        ne0, ne1 = dims[0], dims[1]
        assert ne1 == 260, f'{src}: {ne1} rows, expected 260'
        rb = row_bytes(ne0, tt)
        out_tensors.append((ddown.encode(), (ne0, 256), tt, ('copy', mm, aoff, rb * 256)))
        out_tensors.append((dinj.encode(),  (ne0, 4),   tt, ('copy', mm, aoff + rb * 256, rb * 4)))
        stats['hc_split'] += 1

    # 4) eh_proj column deinterleave: (4096 in, 2048 out) Q4_K -> two (2048, 2048) halves
    dims, tt, aoff, mm = ext['blk.40.nextn.eh_proj.weight']
    assert dims == (4096, 2048) and tt == Q4K, f'eh_proj unexpected {dims} {TN.get(tt)}'
    rb_full = row_bytes(4096, Q4K)   # 16 blocks x 144 = 2304
    rb_half = row_bytes(2048, Q4K)   # 8 blocks x 144 = 1152
    assert rb_full == 2 * rb_half
    out_tensors.append((b'mtp.fc_embedding.weight', (2048, 2048), Q4K,
                        ('deinterleave', mm, aoff, rb_full, rb_half, 0, 2048)))
    out_tensors.append((b'mtp.fc_hidden.weight', (2048, 2048), Q4K,
                        ('deinterleave', mm, aoff, rb_full, rb_half, rb_half, 2048)))
    stats['eh_split'] += 1

    # 5) indexer row fusion: q rows then k rows, both bf16 width 2048
    dq, ttq, aq, mmq = ext['blk.40.indexer.q_proj.weight']
    dk, ttk, ak, mmk = ext['blk.40.indexer.k_proj.weight']
    assert dq == (2048, 512) and dk == (2048, 128) and ttq == ttk == BF16
    out_tensors.append((b'mtp.layers.0.self_attn.indexer.index_qk_proj.weight',
                        (2048, 640), BF16, ('fusion2', mmq, aq, total_bytes(dq, ttq),
                                                    mmk, ak, total_bytes(dk, ttk))))
    stats['idx_fuse'] += 1

    # 6) expert explosion: monoliths (in, inter, 256) -> per-expert contiguous slabs
    for src, kind in [('blk.40.ffn_gate_exps.weight', 'gate_proj'),
                      ('blk.40.ffn_up_exps.weight', 'up_proj'),
                      ('blk.40.ffn_down_exps.weight', 'down_proj')]:
        dims, tt, aoff, mm = ext[src]
        ne0, ne1, nexp = dims
        assert nexp == 256, f'{src}: {nexp} experts'
        rb = row_bytes(ne0, tt)
        slab = rb * ne1
        for e in range(nexp):
            dst = f'mtp.layers.0.mlp.experts.{e}.{kind}.weight'.encode()
            out_tensors.append((dst, (ne0, ne1), tt, ('copy', mm, aoff + e * slab, slab)))
        stats['exploded'] += nexp

    # 7) lm_head duplication: output.weight bytes under a second name
    odims, ott, ooff = text[b'output.weight']
    nb = total_bytes(odims, ott)
    out_tensors.append((b'lm_head.weight', odims, ott, ('copy', tm, ooff, nb)))
    stats['lm_head'] += 1

    print('plan:', dict(stats), f'total {len(out_tensors)} tensors')

    # kv: trunk verbatim
    kvs_out = list(tkvs)

    # layout: sequential, alignment padding
    out_infos = []
    cur = 0
    for nm, dims, tt, prod in out_tensors:
        if prod[0] in ('copy', 'normfix'):
            nb = prod[3]
        elif prod[0] == 'deinterleave':
            nb = row_bytes(dims[0], tt) * dims[1]
        elif prod[0] == 'fusion2':
            nb = prod[3] + prod[6]
        else:
            raise AssertionError(prod[0])
        out_infos.append((nm, dims, tt, cur, nb))
        cur += nb
        cur = (cur + align - 1) // align * align

    w = open(out_path, 'wb')
    w.write(b'GGUF' + struct.pack('<IQQ', 3, len(out_infos), len(kvs_out)))
    for k, vt, v in kvs_out:
        w.write(struct.pack('<Q', len(k))); w.write(k)
        w.write(struct.pack('<I', vt))
        if vt == 8:
            w.write(struct.pack('<Q', len(v))); w.write(v)
        elif vt == 9:
            et, elems = v
            w.write(struct.pack('<IQ', et, len(elems)))
            for e in elems:
                if et == 8: w.write(struct.pack('<Q', len(e))); w.write(e)
                else: w.write(e)
        else:
            w.write(v)
    for nm, dims, tt, off, nb in out_infos:
        w.write(struct.pack('<Q', len(nm))); w.write(nm)
        w.write(struct.pack('<I', len(dims)))
        w.write(struct.pack('<' + 'Q'*len(dims), *dims))
        w.write(struct.pack('<I', tt)); w.write(struct.pack('<Q', off))
    hend = w.tell()
    out_data_off = (hend + align - 1) // align * align
    w.write(b'\0' * (out_data_off - hend))
    print(f'header written, data at +{out_data_off}, copying...')

    done = 0
    last = 0
    total = sum(nb for *_x, nb in [(i[0], i[1], i[2], i[3], i[4]) for i in out_infos])
    for (nm, dims, tt, ooff, nb), (nm2, dims2, tt2, prod) in zip(out_infos, out_tensors):
        assert nm == nm2
        w.seek(out_data_off + ooff)
        kind = prod[0]
        if kind == 'copy':
            _, mm, soff, n = prod
            w.write(mm[soff:soff+n])
        elif kind == 'normfix':
            _, mm, soff, n = prod
            vals = list(struct.unpack(f'<{n//4}f', mm[soff:soff+n]))
            vals = [v - 1.0 for v in vals]
            w.write(struct.pack(f'<{n//4}f', *vals))
        elif kind == 'deinterleave':
            _, mm, soff, rb_full, rb_half, skip, nrows = prod
            buf = bytearray()
            for r in range(nrows):
                base = soff + r * rb_full + skip
                buf += mm[base:base+rb_half]
            w.write(bytes(buf))
        elif kind == 'fusion2':
            _, mm1_, o1, n1, mm2_, o2, n2 = prod
            w.write(mm1_[o1:o1+n1])
            w.write(mm2_[o2:o2+n2])
        done += nb
        if done - last > 4*1024**3:
            last = done
            print(f'  {done/1024**3:.1f} GiB ...')
    w.close()
    print(f'wrote {out_path}: {done/1024**3:.2f} GiB tensor data, {len(out_tensors)} tensors')
    return 0

if __name__ == '__main__':
    sys.exit(main())
