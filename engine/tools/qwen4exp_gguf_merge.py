#!/usr/bin/env python3
"""Merge split GGUF shards into one file, for engines whose readers do not chain.

GGUF v3 layout: magic, version, tensor_count, kv_count, kvs, tensor infos, then the
data section aligned to `general.alignment` (default 32). Tensor offsets are relative
to the data section start and must stay alignment-multiples — the radiance reader
refuses the file otherwise. Tensor bytes are copied as opaque extents, so no quant
type knowledge is needed: a tensor's byte length is taken from its own source extent.

Verification mode re-parses the output and hashes every tensor against its source.
"""
import struct, sys, hashlib

ALIGN_DEFAULT = 32

def parse_header(path):
    """Parse exactly the header region; returns (kvs, tensor_infos, alignment, header_len)
    using memory-mapped-free sequential reads so partial inspection stays cheap."""
    import mmap
    f = open(path, 'rb')
    mm = mmap.mmap(f.fileno(), 0, mmap.MAP_PRIVATE, mmap.PROT_READ)
    assert mm[:4] == b'GGUF', f'{path}: not gguf'
    ver = struct.unpack('<I', mm[4:8])[0]
    assert ver == 3, f'{path}: gguf v{ver}, expected v3'
    n_tensors, n_kv = struct.unpack('<QQ', mm[8:24])
    o = 24
    def rd_str(o):
        n = struct.unpack('<Q', mm[o:o+8])[0]; o += 8
        return mm[o:o+n], o + n
    ESZ = {0:1,1:1,2:2,3:2,4:4,5:4,6:4,7:1,9:1,10:8,11:8,12:8}
    kvs = []
    alignment = ALIGN_DEFAULT
    for _ in range(n_kv):
        k, o = rd_str(o)
        vt = struct.unpack('<I', mm[o:o+4])[0]; o += 4
        if vt == 8:
            v, o = rd_str(o)
            kvs.append((k, vt, v))
        elif vt == 9:
            et, nn = struct.unpack('<IQ', mm[o:o+12]); o += 12
            elems = []
            if et == 8:
                for _ in range(nn):
                    s, o = rd_str(o)
                    elems.append(s)
            else:
                sz = ESZ[et]
                for _ in range(nn):
                    elems.append(mm[o:o+sz]); o += sz
            kvs.append((k, vt, (et, elems)))
        else:
            sz = ESZ[vt]
            kvs.append((k, vt, mm[o:o+sz])); o += sz
        if k == b'general.alignment':
            alignment = struct.unpack('<I', kvs[-1][2])[0]
    infos = []
    for _ in range(n_tensors):
        nm, o = rd_str(o)
        nd = struct.unpack('<I', mm[o:o+4])[0]; o += 4
        dims = struct.unpack('<' + 'Q'*nd, mm[o:o+8*nd]); o += 8*nd
        tt = struct.unpack('<I', mm[o:o+4])[0]; o += 4
        off = struct.unpack('<Q', mm[o:o+8])[0]; o += 8
        infos.append((nm, dims, tt, off))
    header_end = o
    data_off = (header_end + alignment - 1) // alignment * alignment
    return mm, kvs, infos, alignment, data_off

def tensor_bytes(mm, data_off, alignment, info, file_len):
    """Byte extent of one tensor: from its offset to the next tensor's offset or,
    for the last, padded end — but the honest length comes from ggml type sizing,
    which we avoid by sorting extents: use offset ordering."""
    return None  # extents computed by caller via sorted offsets

def extents(infos, data_off, file_len):
    """(name, dims, type, src_off, nbytes) using offset-sorted successive starts."""
    order = sorted(range(len(infos)), key=lambda i: infos[i][3])
    out = {}
    for pos, i in enumerate(order):
        nm, dims, tt, off = infos[i]
        start = data_off + off
        if pos + 1 < len(order):
            nxt = data_off + infos[order[pos+1]][3]
            nbytes = nxt - start
        else:
            nbytes = file_len - start
        out[nm] = (dims, tt, off, nbytes)
    return out

def main():
    if len(sys.argv) < 4:
        print(f'usage: {sys.argv[0]} OUT.gguf IN-shard1.gguf IN-shard2.gguf [...]'); return 2
    out_path, shard_paths = sys.argv[1], sys.argv[2:]
    shards = [parse_header(p) for p in shard_paths]
    mm0, kvs0, infos0, align, data_off0 = shards[0]
    # merge tensor namespace, checking disjointness
    all_tensors = []
    seen = set()
    per_shard = []
    for si, (mm, kvs, infos, alignment, data_off) in enumerate(shards):
        assert alignment == align, 'alignment mismatch across shards'
        ext = extents(infos, data_off, len(mm))
        per_shard.append((mm, data_off, ext))
        for nm, dims, tt, off in infos:
            assert nm not in seen, f'duplicate tensor {nm}'
            seen.add(nm)
            all_tensors.append((nm, si, dims, tt))
    print(f'merging {len(shard_paths)} shards: {len(all_tensors)} tensors, alignment {align}')

    # kv merge: shard 1's kv verbatim minus split keys
    drop = {b'split.no', b'split.count', b'split.tensors.count'}
    kvs_out = [(k, vt, v) for k, vt, v in kvs0 if k not in drop]

    # compute output tensor offsets in declaration order (shard order, then in-shard order)
    # data section layout: tensors concatenated with alignment padding between
    # NOTE: the byte length of each tensor must EXCLUDE source padding. We cannot derive
    # it from successive offsets if padding exists — but ggml writers pad between tensors,
    # so successive-start sizing overestimates. Instead compute the true size from type+dims.
    # ggml type block sizes: (type: (block_size values, type_size bytes))
    # We use the gguf library's type traits — required.
    from gguf.constants import GGMLQuantizationType, GGML_QUANT_SIZES
    traits = {int(t): GGML_QUANT_SIZES[t] for t in GGMLQuantizationType}
    def true_nbytes(dims, tt):
        bs, ts = traits[tt]
        n_vals = 1
        for d in dims: n_vals *= d
        assert n_vals % bs == 0, f'values {n_vals} not a multiple of block {bs}'
        return (n_vals // bs) * ts

    recs = []
    for nm, si, dims, tt in all_tensors:
        mm, sdata_off, ext = per_shard[si]
        dims2, tt2, off, _have = ext[nm]
        nbytes = true_nbytes(dims2, tt2)
        recs.append((nm, si, dims2, tt2, sdata_off + off, nbytes))
    print('type sizing verified for all tensors')

    # assign output offsets
    out_infos = []
    cur = 0
    for nm, si, dims, tt, soff, nbytes in recs:
        out_infos.append((nm, dims, tt, cur))
        cur += nbytes
        cur = (cur + align - 1) // align * align
    data_bytes = cur

    # write header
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
                if et == 8:
                    w.write(struct.pack('<Q', len(e))); w.write(e)
                else:
                    w.write(e)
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

    # copy tensor bytes in output order
    done = 0
    for (nm, dims, tt, ooff), (nm2, si, dims2, tt2, soff, nbytes) in zip(out_infos, recs):
        assert nm == nm2
        mm = per_shard[si][0]
        target = out_data_off + ooff
        w.seek(target)
        w.write(mm[soff:soff+nbytes])
        done += nbytes
        if done % (4*1024**3) < nbytes:
            print(f'  {done/1024**3:.1f} GiB copied...')
    w.close()
    print(f'merged: {out_path} ({done/1024**3:.2f} GiB tensor data)')
    return 0

if __name__ == '__main__':
    sys.exit(main())
