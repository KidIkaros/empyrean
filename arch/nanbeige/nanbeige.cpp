/* nanbeige -- Nanbeige's looped LLaMA-shaped decoder (Nanbeige4.3-3B, `model_type: nanbeige`).
 *
 * ============================== THE LOOP ==============================
 *
 * The checkpoint holds `num_hidden_layers` PHYSICAL layers (22 for the 3B) with llama-standard
 * tensor names, but the forward pass applies them `num_loops` times (2), with one RMSNorm over
 * the residual stream after every loop (skip_loop_final_norm false — the same `model.norm`
 * weight serves as the inter-loop norm AND the final norm):
 *
 *   x = embed(tokens)
 *   num_loops times:
 *       physical layers 0..21, each a plain pre-norm attention + SwiGLU layer
 *       x = rmsnorm(x)
 *   logits = x @ lm_head
 *
 * Two facts make correct serving non-obvious, and both are the whole reason this plugin exists:
 *
 *   1. The weights are shared across the loops, but the KV cache is NOT: the attention of loop L
 *      reads and writes its own keys and values (the reference's cache index is
 *      loop * num_physical_layers + layer). Serving the checkpoint as a plain 22-layer llama
 *      silently runs half the model's compute; sharing one KV across loops silently serves a
 *      different model. Each loop application is therefore its own bound layer of the KV group —
 *      n_layer * num_loops slots — exactly the inkling2 pattern of one physical weight set under
 *      several layer applications.
 *
 *   2. The ops need no duplication: the KV slot reaches the attention and kv_store kernels as a
 *      step-time argument (kv_cache(group, layer)), not a declare-time constant, so the second
 *      loop's applications are copies of the physical layers' declared blocks with only their
 *      layer index changed. Op re-issue within one step is precedented (rad_block_readout.h's
 *      midloop).
 *
 * ============================== WHAT IT SERVES ==============================
 *
 * `model_type: nanbeige` with NanbeigeForCausalLM: hidden 3072, 48 query heads over 8 KV heads at
 * head_dim 128, full rotary at theta 1.2e8, SwiGLU at 10752, RMS norms, no biases, no q/k head
 * norms, no sliding window, an untied 166144-row head, vocab parallel edges as llama. A dense
 * bf16 checkpoint, its linears quantised by the recipe at convert time (rotated int8, exactly
 * llama_fp8's dense path — the activations carry the int8 code pairs where the kernels serve
 * them). Everything else — a routed FFN, biases, partial rotary, loop_loss_weights that change
 * the loop count, a skip_loop_final_norm container — is refused by name.
 */
#include <cstring>
#include <vector>

#include <arch/rad_arch.h>
#include <arch/rad_block_attn_q.h>
#include <arch/rad_block_mlp_q.h>

namespace nanbeige {

using namespace rad::arch;

struct Layer {
    AttnQ attn;
    MlpQ  mlp;
};

struct Model {
    Names   nm{""};
    Geom    g{};
    int64_t n_rot = 0;
    int64_t n_phys = 0;          /* physical layers in the checkpoint (22) */
    int64_t n_loops = 0;         /* forward passes over them (2) */
    int64_t n_apps = 0;          /* layer applications: n_phys * n_loops (44) */

    rad_kvgroup kv_full = 0;

    bool    trunk_i8 = false;
    int64_t trunk_g8 = RAD_SCALE_GROUP;

    rad_buf b_x = 0, b_hout = 0, b_logits = 0;
    ActQ  a_h{};
    rad_buf b_qkv = 0;
    rad_buf b_q   = 0;
    ActQ  a_attn{};
    rad_buf b_gate_up = 0;
    ActQ  a_ffn{};

    rad_weight w_tok = 0, w_out_norm = 0, w_lm_head = 0;
    rad_op op_embed = 0, op_embed_ar = 0, op_loop_norm = 0, op_final_norm = 0, op_gather = 0,
           op_logits = 0;

    std::vector<Layer> phys;     /* the checkpoint's layers, declared once */
    std::vector<Layer> apps;     /* n_apps entries; loop-1+ copies with application KV slots */
};

static Model g_model[MAX_SLOTS];

static int check_format(const RadModelMeta* meta) {
    const char* q = meta->quant ? meta->quant : "";
    if (*q && std::strncmp(q, "fp8", 3) != 0) {
        fprintf(stderr, "radiance: nanbeige serves an unquantised checkpoint (a recipe quantises "
                        "at convert) and this one declares '%s'\n", q);
        return RAD_E_UNSUPPORTED;
    }
    if (meta->n_expert > 0) {
        fprintf(stderr, "radiance: nanbeige has no routed feed-forward and this checkpoint "
                        "declares %lld experts\n", (long long)meta->n_expert);
        return RAD_E_UNSUPPORTED;
    }
    return RAD_OK;
}

static int declare(RadBuilder* b, const RadModelMeta* meta, const RadBuildCtx* ctx) {
    if (!b || !meta || !ctx) return RAD_E_INVAL;
    if (ctx->rank < 0 || ctx->rank >= MAX_RANKS || rad_build_slot(ctx) >= MAX_SLOTS)
        return RAD_E_INVAL;

    Model& m = g_model[rad_build_slot(ctx)];
    m = Model{};
    m.nm = Names(ctx->scope);
    RAD_ARCH_TRY(check_format(meta));
    RAD_ARCH_TRY(geom_from(m.g, meta, ctx, "bf16", RAD_BF16));

    Geom&  g  = m.g;
    Names& nm = m.nm;
    m.n_phys  = g.n_layer;

    /* ---- the loop schedule. The reference's count: len(loop_loss_weights) + 1 when that list
     * is non-empty, else num_loops. The inter-loop norm is part of the trained forward pass; a
     * container converted from a skip_loop_final_norm checkpoint computes something else and is
     * refused rather than served wrong. */
    {
        /* loop_loss_weights flattens as space-separated scalars under its own name; non-empty,
         * the loop count is its length + 1 (the reference's rule). The release ships it empty. */
        long long loops = rad_meta_geti(meta, "num_loops", 0);
        if (const char* lw = rad_meta_gets(meta, "loop_loss_weights", "")) {
            int nw = 0;
            for (const char* p = lw; *p;) {
                while (*p == ' ') ++p;
                if (!*p) break;
                ++nw;
                while (*p && *p != ' ') ++p;
            }
            if (nw > 0) loops = nw + 1;
        }
        if (rad_meta_geti(meta, "skip_loop_final_norm", 0)) {
            fprintf(stderr, "radiance: nanbeige: skip_loop_final_norm is set — the loop output "
                            "passes no final RMSNorm, which is not the forward pass this plugin "
                            "implements (the release trains with the norm applied after every "
                            "loop)\n");
            return RAD_E_UNSUPPORTED;
        }
        if (loops < 2 || loops > 8) {
            fprintf(stderr, "radiance: nanbeige: num_loops is %lld; this plugin serves the looped "
                            "model (2 to 8 passes). A plain single-pass llama-shaped checkpoint "
                            "belongs to the llama plugin, and serving it here would only double "
                            "its compute for nothing\n", loops);
            return RAD_E_UNSUPPORTED;
        }
        m.n_loops = loops;
        m.n_apps  = m.n_phys * m.n_loops;
    }

    /* The rotary width is the whole head unless partial_rotary_factor says otherwise. */
    {
        double prf = rad_meta_getf(meta, "partial_rotary_factor", 0.0);
        if (!(prf > 0.0)) prf = rad_meta_getf(meta, "rope_parameters.partial_rotary_factor", 0.0);
        m.n_rot = prf > 0.0 ? (int64_t)(g.head_dim * prf) : g.head_dim;
    }
    if (m.n_rot <= 0 || m.n_rot > g.head_dim || (m.n_rot & 1)) {
        fprintf(stderr, "radiance: nanbeige: rotary width %lld is not an even width inside "
                        "head_dim %lld\n", (long long)m.n_rot, (long long)g.head_dim);
        return RAD_E_INVAL;
    }
    RAD_ARCH_TRY(yarn_from(g, meta, "", m.n_rot));

    /* ---- the KV cache. One full-attention group, but n_apps bound slots: every loop keeps its
     * own keys and values, so the cache is num_loops times the physical depth. This is the
     * honest memory cost of the architecture — the loop trades compute for WEIGHT bytes, never
     * for KV bytes. */
    RadKVGroupDecl fd{};
    fd.kind      = RAD_KV_FULL;
    fd.dtype     = rad_kv_cache_dtype(ctx, RAD_BF16);
    fd.n_head_kv = g.n_head_kv;
    fd.head_dim  = g.head_dim;
    m.kv_full = rad_decl_kv_group(b, nm.f("kv_attn"), &fd);
    if (!m.kv_full) return RAD_E_INVAL;
    g.kv_dtype = rad_dtype_name(fd.dtype);
    for (int64_t a = 0; a < m.n_apps; ++a)
        RAD_ARCH_TRY(rad_bind_layer_kv(b, (int)a, m.kv_full));

    /* ---- the trunk's stored format, read from the first layer's fused q|k_v before any
     * activation is declared (llama_fp8's dense path, unchanged). */
    const int64_t q_dim = g.q_dim(), kv_dim = g.kv_dim();
    m.phys.resize((size_t)m.n_phys);
    if (m.n_phys > 0) {
        const char* pre = "model.layers";
        RAD_ARCH_TRY(m.phys[0].attn.qkv.probe(
            b, nm, g, nm.f("blk.0.attn_qkv"),
            { nm.ckpt("%s.0.self_attn.q_proj.weight", pre),
              nm.ckpt("%s.0.self_attn.k_proj.weight", pre),
              nm.ckpt("%s.0.self_attn.v_proj.weight", pre) }));
        RadEncoding enc{};
        m.trunk_i8 = weight_enc(b, nm.f("blk.0.attn_qkv.weight"), &enc) &&
                     (linear_is_w8h(enc) || linear_is_wnh(enc));
        if (m.trunk_i8) m.trunk_g8 = linear_w8h_group(enc);
    }
    if (m.trunk_i8 && (g.n_embd % m.trunk_g8 || q_dim % m.trunk_g8 || g.n_ff % m.trunk_g8)) {
        fprintf(stderr, "radiance: nanbeige: the int8 trunk keeps one scale a %lld of K, which "
                        "does not divide this rank's widths (hidden %lld, attention %lld, "
                        "feed-forward %lld)\n",
                (long long)m.trunk_g8, (long long)g.n_embd, (long long)q_dim, (long long)g.n_ff);
        return RAD_E_UNSUPPORTED;
    }

    /* ---- activations: llama_fp8's, the int8 producers where the kernels serve them. */
    if (m.trunk_i8) {
        if (rad_op_declared(b, "rmsnorm_had_quant_i8g") &&
            (g.world != 2 || rad_op_declared(b, "ar_rmsnorm_had_quant_i8g")))
            m.a_h.q8_fed = m.a_h.q8_rot = true;
        if (rad_op_declared(b, "gated_had_quant_i8g")) m.a_ffn.q8_fed = m.a_ffn.q8_rot = true;
        if (rad_op_declared(b, "had_quant_act_i8g")) m.a_attn.q8_fed = m.a_attn.q8_rot = true;
    }
    m.b_x      = decl_b(b, nm.f("x"),        g.act_dtype, {g.max_tok, g.n_embd});
    m.a_h.x    = decl_b(b, nm.f("h"),        g.act_dtype, {g.max_tok, g.n_embd});
    RAD_ARCH_TRY(m.a_h.declare_qs(b, nm, g, "h", g.n_embd, 0, m.trunk_i8, !m.a_h.q8_fed,
                                 m.trunk_g8));
    m.b_qkv    = decl_b(b, nm.f("attn_qkv"), g.act_dtype, {g.max_tok, q_dim + 2 * kv_dim});
    m.b_q      = decl_b(b, nm.f("attn_q"),   g.act_dtype, {g.max_tok, q_dim});
    m.a_attn.x = decl_b(b, nm.f("attn_out"), g.act_dtype, {g.max_tok, q_dim});
    RAD_ARCH_TRY(m.a_attn.declare_qs(b, nm, g, "attn_out", q_dim, 0, m.trunk_i8,
                                    !m.a_attn.q8_fed, m.trunk_g8));
    m.b_gate_up = decl_b(b, nm.f("gate_up"), g.act_dtype, {g.max_tok, 2 * g.n_ff});
    m.a_ffn.x   = decl_b(b, nm.f("ffn"),     g.act_dtype, {g.max_tok, g.n_ff});
    RAD_ARCH_TRY(m.a_ffn.declare_qs(b, nm, g, "ffn", g.n_ff, 0, m.trunk_i8, !m.a_ffn.q8_fed,
                                   m.trunk_g8));
    m.b_hout   = decl_b(b, nm.f("h_out"),    g.act_dtype, {g.max_logit_rows, g.n_embd});
    m.b_logits = decl_b(b, nm.f("logits"),   RAD_F32,     {g.max_logit_rows, g.n_vocab});
    RAD_ARCH_TRY(rad_declare_logits(b, m.b_logits));

    /* ---- the vocabulary edges. Nanbeige4.3's head is untied; the embedding is the fallback for
     * smaller family members, as in llama. */
    RAD_ARCH_TRY(map_copy(b, nm.f("token_embd.weight"), nm.ckpt("model.embed_tokens.weight")));
    RAD_ARCH_TRY(map_copy(b, nm.f("output_norm.weight"), nm.ckpt("model.norm.weight")));
    RAD_ARCH_TRY(map_copy_alt(b, nm.f("output.weight"), nm.ckpt("lm_head.weight"),
                              nm.ckpt("model.embed_tokens.weight")));
    m.w_tok = decl_w(b, nm.f("token_embd.weight"), RAD_BF16, {g.n_vocab, g.n_embd},
                     RAD_ACCESS_VOCAB, RAD_SHARD_ROW, grp_model());
    m.w_out_norm = decl_w(b, nm.f("output_norm.weight"), RAD_F32, {g.n_embd},
                          RAD_ACCESS_PER_TOKEN, RAD_SHARD_NONE, grp_model());
    m.w_lm_head = decl_w(b, nm.f("output.weight"),
                         weight_codes_dtype(b, nm.f("output.weight"), RAD_BF16),
                         {g.n_vocab, g.n_embd}, RAD_ACCESS_VOCAB, RAD_SHARD_ROW, grp_model());

    m.op_embed = rw(b, RAD_OP(b, "embed_lookup",
                        RAD_PARAMS(RAD_RANGE("M", 1, g.max_tok), RAD_INT("n_embd", g.n_embd),
                                   RAD_INT("n_vocab", g.n_vocab), RAD_STR("dtype", g.dtype),
                                   RAD_INT("vocab_offset", g.vocab_off)),
                        RAD_WEIGHTS(m.w_tok)),
                    {}, {m.b_x});
    if (g.world > 1)
        m.op_embed_ar = decl_all_reduce_exact(b, g, m.b_x);

    /* ---- the physical layers, declared once each: the weights exist exactly this many times in
     * the checkpoint, and the blocks hold their handles. */
    AttnQ::Wire aw{};
    aw.x = m.b_x; aw.h = m.a_h; aw.qkv = m.b_qkv; aw.q = m.b_q; aw.attn = m.a_attn;
    MlpQ::Wire mw{};
    mw.x = m.b_x; mw.h = m.a_h; mw.gate_up = m.b_gate_up; mw.ffn = m.a_ffn;

    for (int64_t l = 0; l < m.n_phys; ++l) {
        Layer& lay = m.phys[(size_t)l];
        const LayerFold f = layer_fold(g, l, m.n_phys, nullptr, 0, m.op_embed_ar != 0);

        const char* pre = "model.layers";
        AttnQ::Src as{};
        as.norm = nm.ckpt("%s.%lld.input_layernorm.weight",  pre, (long long)l);
        as.q    = nm.ckpt("%s.%lld.self_attn.q_proj.weight", pre, (long long)l);
        as.k    = nm.ckpt("%s.%lld.self_attn.k_proj.weight", pre, (long long)l);
        as.v    = nm.ckpt("%s.%lld.self_attn.v_proj.weight", pre, (long long)l);
        as.o    = nm.ckpt("%s.%lld.self_attn.o_proj.weight", pre, (long long)l);
        RAD_ARCH_TRY(lay.attn.declare(b, nm, g, (int)l, m.kv_full, m.n_rot, aw, as,
                                      f.mix_fold, false, f.mix_ar_in, f.mix_ar_out));

        MlpQ::Src ms{};
        ms.norm = nm.ckpt("%s.%lld.post_attention_layernorm.weight", pre, (long long)l);
        ms.gate = nm.ckpt("%s.%lld.mlp.gate_proj.weight",            pre, (long long)l);
        ms.up   = nm.ckpt("%s.%lld.mlp.up_proj.weight",              pre, (long long)l);
        ms.down = nm.ckpt("%s.%lld.mlp.down_proj.weight",            pre, (long long)l);
        RAD_ARCH_TRY(lay.mlp.declare(b, nm, g, (int)l, mw, ms, true, f.mlp_add,
                                     f.mlp_ar_in, f.mlp_ar_out));
    }

    /* ---- the applications. Every loop applies the same physical layers, but each application
     * attends its own KV slot (the reference's cache index loop * n_phys + layer). The KV slot
     * reaches the kernels as a step-time argument from the block's `layer` member, so loop 1+'s
     * applications are copies with only that member re-pointed; no weight or op is duplicated.
     * The blocks' ops are issued once per application per step, which rad_block_readout.h's
     * midloop already does within a step. */
    m.apps.resize((size_t)m.n_apps);
    for (int64_t a = 0; a < m.n_apps; ++a) {
        m.apps[(size_t)a] = m.phys[(size_t)(a % m.n_phys)];
        m.apps[(size_t)a].attn.layer = (int)a;
    }

    /* ---- the loop norms: one RMSNorm over the residual stream after EVERY loop, all with the
     * checkpoint's single model.norm weight. Mid-loop it rewrites the stream in place (the next
     * loop reads the normed stream); after the final loop it produces the rows the gather reads,
     * exactly llama's final-norm position. rmsnorm in place is the rope ops' own pattern. */
    m.op_loop_norm = rw(b, RAD_OP(b, "rmsnorm",
                            RAD_PARAMS(RAD_RANGE("M", 1, g.max_tok), RAD_INT("n", g.n_embd),
                                       RAD_F64("eps", g.eps), RAD_F64("wadd", 0.0),
                                       RAD_STR("dtype", g.dtype)),
                            RAD_WEIGHTS(m.w_out_norm)),
                        {m.b_x}, {m.b_x});
    m.op_final_norm = rw(b, RAD_OP(b, "rmsnorm",
                             RAD_PARAMS(RAD_RANGE("M", 1, g.max_tok), RAD_INT("n", g.n_embd),
                                        RAD_F64("eps", g.eps), RAD_F64("wadd", 0.0),
                                        RAD_STR("dtype", g.dtype)),
                             RAD_WEIGHTS(m.w_out_norm)),
                         {m.b_x}, {m.a_h.x});
    m.op_gather = rw(b, RAD_OP(b, "gather_rows",
                         RAD_PARAMS(RAD_RANGE("M", 1, g.max_logit_rows),
                                    RAD_INT("n", g.n_embd), RAD_STR("dtype", g.dtype)),
                         RAD_NOWEIGHTS),
                     {m.a_h.x}, {m.b_hout});
    m.op_logits = rw(b, RAD_OP(b, "logits_gemm",
                         RAD_PARAMS(RAD_RANGE("M", 1, g.max_logit_rows),
                                    RAD_INT("n_vocab", g.n_vocab),
                                    RAD_INT("n_embd", g.n_embd), RAD_STR("dtype", g.dtype)),
                         RAD_WEIGHTS(m.w_lm_head)),
                     {m.b_hout}, {m.b_logits});

    rad_note(b, "rank %d/%d: %lld physical layers run as %lld applications (%lld loops), every "
                "application its own KV slot; n_head=%lld n_head_kv=%lld head_dim=%lld rot=%lld "
                "n_ff=%lld vocab=[%lld,%lld)",
             g.rank, g.world, (long long)m.n_phys, (long long)m.n_apps, (long long)m.n_loops,
             (long long)g.n_head, (long long)g.n_head_kv, (long long)g.head_dim,
             (long long)m.n_rot, (long long)g.n_ff,
             (long long)g.vocab_off, (long long)(g.vocab_off + g.n_vocab));
    rad_note(b, "the loop trades compute for weight bytes alone: the KV cache is the full %lld "
                "layers of it. model.norm normalises the stream after every loop, the inter-loop "
                "and final norms one weight as trained",
             (long long)m.n_apps);
    if (m.trunk_i8)
        rad_note(b, "a dense bf16 checkpoint, every linear quantised by the recipe to rotated "
                    "int8 with one scale a [1 x %lld] of K, read against int8 activations with a "
                    "scale per (token, %lld)", (long long)m.trunk_g8, (long long)m.trunk_g8);
    return RAD_OK;
}

static void step(RadCtx* c, const RadBatch* batch) {
    Model& m = g_model[rad_slot(c)];
    if (batch->draft_pass != 0) {
        rad_step_fail(c, "the batch asks for a drafter pass and nanbeige declares no drafter");
        return;
    }

    RAD_ISSUE(c, m.op_embed,
              praw(batch->token_ids, RAD_I32, batch->n_tok), RAD_W(m.w_tok),
              brows(m.b_x, batch->n_tok));
    if (m.op_embed_ar && !ar_wire_is_exact(m.g, batch->n_tok))
        RAD_ISSUE_N(c, m.op_embed_ar, (int64_t)batch->n_tok * m.g.n_embd,
                    brows(m.b_x, batch->n_tok), RAD_NONE);

    /* The loop: physical layers in order, the stream normed after every pass. Application order
     * is loop-major — loop 0's layers 0..21, then loop 1's — which is the application index
     * order, so one flat walk serves both. */
    for (int64_t a = 0; a < m.n_apps; ++a) {
        m.apps[(size_t)a].attn.step(c, batch);
        m.apps[(size_t)a].mlp.step(c, batch);
        if ((a + 1) % m.n_phys == 0 && a + 1 < m.n_apps)
            RAD_ISSUE(c, m.op_loop_norm,
                      brows(m.b_x, batch->n_tok), RAD_W(m.w_out_norm), brows(m.b_x, batch->n_tok));
    }

    RAD_ISSUE(c, m.op_final_norm,
              brows(m.b_x, batch->n_tok), RAD_W(m.w_out_norm), brows(m.a_h.x, batch->n_tok));
    if (batch->n_out > 0) {
        RAD_ISSUE_N(c, m.op_gather, batch->n_out,
                    brows(m.a_h.x, batch->n_tok),
                    praw(batch->out_ids, RAD_I32, batch->n_out),
                    brows(m.b_hout, batch->n_out));
        RAD_ISSUE_N(c, m.op_logits, batch->n_out,
                    brows(m.b_hout, batch->n_out), RAD_W(m.w_lm_head),
                    brows(m.b_logits, batch->n_out));
    }
}

/* No drafter is trained for the looped trunk today; a plain container speculates not at all. */
static int probe(const RadModelMeta* meta, RadArchProbe* out) {
    if (!meta || !out) return RAD_E_INVAL;
    out->draft_depth = 0;
    if (!meta->quant || !meta->quant[0])
        out->chain_pays = RAD_CHAIN_ALWAYS;
    return RAD_OK;
}

}  /* namespace nanbeige */

#ifndef RAD_ARCH_NO_EXPORTS
/* Every per-instance state above is indexed by slot (rad_build_slot / rad_slot). */
RAD_ARCH_MULTI_INSTANCE()
RAD_ARCH_PROBE(nanbeige)
RAD_ARCH_PLUGIN_CLAIMS(nanbeige, "0.1.0",
                       "Nanbeige's looped llama-shaped decoders (Nanbeige4.3-3B and family): "
                       "physical layers applied num_loops times, KV isolated per loop, the "
                       "stream normed between loops",
                       { "nanbeige", "", 0, 0 })
#endif
