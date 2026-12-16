// R4D attention at six queries per KV head, head_dim 128: Nanbeige4.3-3B (48 query heads over
// 8 KV heads). Geometry only; r4d_attn_paged_gqa8.hip is the body. The ratio changes one bound,
// stated in the row table:
//
//   decode verify width   64 / gqa = 10 query positions (60 rows of q_len * gqa)
//
// The prefill geometry needs no adaptation: ROWS = NWARPS * 16 must be a multiple of the ratio,
// and six divides the gqa-8 unit's 384 (24 warps) exactly -- 64 query positions a block, where
// gqa 7 had to step down to 21 warps. The decode cap is the multiple of the ratio at or under
// the body's 64: 60 rows, ten query positions rather than eight. Both numbers are compile-time
// geometry (BLOCK_Q = ROWS / GQA in the prefill kernel), not tuning knobs.
//
// No head_dim 256 leg: Nanbeige is 128 throughout, and a second instantiation would widen the
// module for a geometry nothing serves.
#define R4D_ATTN_GQA         6
#define R4D_ATTN_H128        1
#define R4D_ATTN_H256        0
#define G8_MAX_DECODE_ROWS   60

#include "r4d_attn_paged_gqa8.hip"
