#!/usr/bin/env python3
"""Transforming merge for the Qwen4-35B-A3B-Disciplined GSQ-RCO shards.

Beyond concatenating the split GGUF shards this performs the layout translation
the radiance qwen4exp plugin expects, per llama.cpp's conversion/qwen4exp.py
_SHARED_INPUT_MERGES ground truth (merged = [a | b] row-concatenation):

  blk.N.attn_qkv_gate.weight   -> blk.N.attn_qkv.weight   rows [0, 8192)
                                + blk.N.attn_gate.weight  rows [8192, 12288)
  blk.N.ssm_beta_alpha.weight  -> blk.N.ssm_beta.weight   rows [0, 32)
                                + blk.N.ssm_alpha.weight  rows [32, 64)
  blk.N.hc_attn_down_inject.*  -> blk.N.hc_attn_down.weight    rows [0, 256)
                                + blk.N.hc_attn_inject.weight  rows [256, 260)
  blk.N.hc_ffn_down_inject.*   -> same split

blk.40 is the MTP draft layer, not part of the base model's forward pass: dropped
entirely (shards are preserved on disk; the head can be converted and appended
later). block_count is rewritten 41 -> 40. Row splits are byte-exact because ggml
encodes each row independently and every row width here is a whole multiple of
its type's block size.
"""
import struct, sys, re, os
from collections import Counter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from qwen4exp_gguf_merge import parse_header
from gguf.constants import GGMLQuantizationType, GGML_QUANT_SIZES

TRAITS = {int(t): GGML_QUANT_SIZES[t] for t in GGMLQuantizationType}
TN = {int(t): t.name for t in GGMLQuantizationType}

def true_nbytes_row(ne0, tt):
    bs, ts = TRAITS[tt]
    assert ne0 % bs == 0, f'row width {ne0} not a multiple of block {bs} for type {TN.get(tt)}'
    return (ne0 // bs) * ts

# split spec: pattern -> list of (out_suffix, row_start, row_end) with rows in ggml ne1 units
# verified against census geometry: qkv_gate ne1=12288, beta_alpha ne1=64, down_inject ne1=260
SPLITS = [
    (re.compile(rb'^(blk\.\d+)\.attn_qkv_gate\.weight$'), 12288, [
        (b'attn_qkv.weight', 0, 8192), (b'attn_gate.weight', 8192, 12288)]),
    (re.compile(rb'^(blk\.\d+)\.ssm_beta_alpha\.weight$'), 64, [
        (b'ssm_beta.weight', 0, 32), (b'ssm_alpha.weight', 32, 64)]),
    (re.compile(rb'^(blk\.\d+)\.hc_attn_down_inject\.weight$'), 260, [
        (b'hc_attn_down.weight', 0, 256), (b'hc_attn_inject.weight', 256, 260)]),
    (re.compile(rb'^(blk\.\d+)\.hc_ffn_down_inject\.weight$'), 260, [
        (b'hc_ffn_down.weight', 0, 256), (b'hc_ffn_inject.weight', 256, 260)]),
]

def main():
    if len(sys.argv) != 4:
        print(f'usage: {sys.argv[0]} OUT.gguf SHARD1.gguf SHARD2.gguf'); return 2
    out_path, p1, p2 = sys.argv[1], sys.argv[2], sys.argv[3]
    s1 = parse_header(p1)
    s2 = parse_header(p2)
    mm1, kvs1, infos1, align, data_off1 = s1
    mm2, kvs2, infos2, align2, data_off2 = s2
    assert align == align2

    def extents_of(mm, infos, data_off):
        order = sorted(range(len(infos)), key=lambda i: infos[i][3])
        ext = {}
        for pos, i in enumerate(order):
            nm, dims, tt, off = infos[i]
            ext[nm] = (dims, tt, data_off + off)
        return ext
    ext1 = extents_of(mm1, infos1, data_off1)
    ext2 = extents_of(mm2, infos2, data_off2)

    # build the output tensor list: (out_name, dims, type, src_mm, src_abs_off, nbytes)
    out_tensors = []
    stats = Counter()

    def emit_copy(nm, dims, tt, mm, soff):
        ne0 = dims[0]
        rowb = true_nbytes_row(ne0, tt)
        nrows = dims[1] if len(dims) >= 2 else 1
        nb = rowb * nrows
        for extra in dims[2:]:
            nb *= extra  # 3d expert tensors: rows*experts contiguous
        # careful: for 3d, row width is still ne0 and rows multiply out — the product is total
        nv = 1
        for d in dims: nv *= d
        bs, ts = TRAITS[tt]
        nb = (nv // bs) * ts
        out_tensors.append((nm, dims, tt, mm, soff, nb))
        stats['copied'] += 1

    def emit_split(mm, soff, dims, tt, prefix, parts):
        ne0, ne1 = dims[0], dims[1]
        rowb = true_nbytes_row(ne0, tt)
        for suffix, r0, r1 in parts:
            nb = rowb * (r1 - r0)
            out_tensors.append((prefix + b'.' + suffix, (ne0, r1 - r0), tt, mm,
                                soff + r0 * rowb, nb))
        stats['split'] += 1

    def process(mm, ext, items):
        for nm, dims, tt, off in items:
            if nm not in ext:  # shouldn't happen
                raise RuntimeError(f'{nm} missing from extents')
            dims2, tt2, soff = ext[nm]
            if re.match(rb'^blk\.40\.', nm):
                stats['dropped_mtp'] += 1
                continue
            handled = False
            for pat, expect_rows, parts in SPLITS:
                m2 = pat.match(nm)
                if m2:
                    assert dims2[1] == expect_rows, f'{nm}: {dims2[1]} rows, expected {expect_rows}'
                    emit_split(mm, soff, dims2, tt2, m2.group(1), parts)
                    handled = True
                    break
            if not handled:
                emit_copy(nm, dims2, tt2, mm, soff)

    process(mm1, ext1, infos1)
    process(mm2, ext2, infos2)
    print(f'tensors: {stats["copied"]} copied verbatim, {stats["split"]} split-transformed, '
          f'{stats["dropped_mtp"]} dropped (MTP blk.40); output total {len(out_tensors)}')

    # kv: shard 1 verbatim minus split keys, block_count 41 -> 40
    drop = {b'split.no', b'split.count', b'split.tensors.count'}
    kvs_out = []
    for k, vt, v in kvs1:
        if k in drop: continue
        if k == b'qwen4exp.block_count':
            v = struct.pack('<Q', 40) if vt == 10 else struct.pack('<I', 40) if vt == 4 else v
            print('block_count rewritten 41 -> 40')
        kvs_out.append((k, vt, v))

    # layout: declaration order, alignment padding between tensors
    out_infos = []
    cur = 0
    for nm, dims, tt, mm, soff, nb in out_tensors:
        out_infos.append((nm, dims, tt, cur))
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
    for nm, dims, tt, off in out_infos:
        w.write(struct.pack('<Q', len(nm))); w.write(nm)
        w.write(struct.pack('<I', len(dims)))
        w.write(struct.pack('<' + 'Q'*len(dims), *dims))
        w.write(struct.pack('<I', tt)); w.write(struct.pack('<Q', off))
    hend = w.tell()
    out_data_off = (hend + align - 1) // align * align
    w.write(b'\0' * (out_data_off - hend))
    print(f'header written, data at +{out_data_off}')

    done = 0
    last = 0
    for (nm, dims, tt, ooff), (nm2, dims2, tt2, mm, soff, nb) in zip(out_infos, out_tensors):
        assert nm == nm2
        w.seek(out_data_off + ooff)
        w.write(mm[soff:soff+nb])
        done += nb
        if done - last > 4*1024**3:
            last = done
            print(f'  {done/1024**3:.1f} GiB copied...')
    w.close()
    print(f'wrote {out_path}: {done/1024**3:.2f} GiB tensor data, {len(out_tensors)} tensors')
    return 0

if __name__ == '__main__':
    sys.exit(main())
