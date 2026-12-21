import { cpus, freemem, totalmem } from "node:os"
import { basename, join } from "node:path"
import { PATHS } from "./config.ts"
import { type HfSearchHit } from "./hf.ts"
import {
  type BenchContender,
  type ConvertSource,
  type PresetItem,
  type RecipeItem,
  type TelemetrySnapshot,
} from "./system.ts"

export type FitLevel = "Perfect" | "Good" | "Marginal" | "Too Tight"
export type RunMode = "GPU" | "MoE" | "Hybrid" | "Too Tight"
export type FitCategory = "coding" | "general" | "moe" | "vision" | "media"
export type FitSourceKind = "rad-hf" | "local-rad" | "local-convert" | "hf-live"

export type FitFilterMode = "runnable" | "perfect" | "good+" | "all"
export type FitSortMode = "score" | "tps" | "mem" | "params" | "name"
export type FitCategoryFilter =
  | "all"
  | "rad-hf"
  | "local-convert"
  | "installed"
  | "coding"
  | "moe"
  | "multimodal"

export interface HardwareProfile {
  gpuName: string
  vramTotalGiB: number
  vramFreeGiB: number
  ramTotalGiB: number
  ramFreeGiB: number
  gpuBwGBs: number
  cpuCores: number
  backend: string
}

export interface CuratedRadianceModelSpec {
  id: string
  name: string
  family: string
  paramsLabel: string
  totalParamsB: number
  activeParamsB: number
  isMoe: boolean
  quant: string
  sizeGiB: number
  category: FitCategory
  drafter: "DFlash2" | "MTP" | "DSpark" | "none"
  repoId: string
  maxCtx: number
  kvRecommended: "i4r" | "i8" | "bf16"
  notes: string
  benchKey?: string
  localAliasId?: string
  hasVision?: boolean
  supportsKvStreaming?: boolean
}

export interface UnifiedFitEntry {
  id: string
  name: string
  family: string
  sourceKind: FitSourceKind
  sourceLabel: string
  paramsLabel: string
  totalParamsB: number
  activeParamsB: number
  isMoe: boolean
  format: string
  drafter: string
  category: FitCategory
  installed: boolean
  compatible: boolean
  incompatibleReason?: string
  score: number
  qualityScore: number
  speedScore: number
  fitScore: number
  contextScore: number
  fitLevel: FitLevel
  runMode: RunMode
  estMemGiB: number
  estVramGiB: number
  estRamGiB: number
  memPctOfVram: number
  estTps: number
  untunedScore: number
  untunedFitLevel: FitLevel
  untunedRunMode: RunMode
  untunedMemGiB: number
  tunedFitLevel: FitLevel
  tunedRunMode: RunMode
  scoreDelta: number
  vramSavedGiB: number
  appliedTechniques: string[]
  targetCtx: number
  notes: string
  repoId?: string
  presetId?: string
  radPath?: string
  convertSource?: ConvertSource
  suggestedRecipe?: string
  requiredSetFlags?: string[]
  extraQuantFlags?: string[]
}

export const OFFICIAL_RADIANCE_HF_CATALOG: readonly CuratedRadianceModelSpec[] = [
  // Qwen3.5 / 3.6 / 3.8 / 4
  {
    id: "hf:StillDeadcode/qwen3.8-27b-iqr-v4",
    name: "Qwen 3.8 27B IQR-V4",
    family: "Qwen 3.8",
    paramsLabel: "27B",
    totalParamsB: 27,
    activeParamsB: 27,
    isMoe: false,
    quant: "IQR-V4",
    sizeGiB: 12.1,
    category: "coding",
    drafter: "DFlash2",
    repoId: "StillDeadcode/qwen3.8-27b-iqr-v4",
    maxCtx: 131072,
    kvRecommended: "i4r",
    notes: "Official Empyrean Qwen 3.8 27B (vision in RAM, DFlash2, 64K i4r KV in VRAM).",
    benchKey: "radiance-qwen38-tuned",
    localAliasId: "qwen38",
    hasVision: true,
  },
  {
    id: "hf:StillDeadcode/qwen3.8-27b-iq8r-dflash",
    name: "Qwen 3.8 27B IQ8R + DFlash2",
    family: "Qwen 3.8",
    paramsLabel: "27B",
    totalParamsB: 27,
    activeParamsB: 27,
    isMoe: false,
    quant: "IQ8R",
    sizeGiB: 28.4,
    category: "coding",
    drafter: "DFlash2",
    repoId: "StillDeadcode/qwen3.8-27b-iq8r-dflash",
    maxCtx: 131072,
    kvRecommended: "i8",
    hasVision: true,
    notes: "Near-lossless IQ8R container; needs host RAM spill on 16 GB card.",
  },
  {
    id: "hf:gostar77/hemmingway-1.5-iq4r-s-tool-tail-mtp-gptq",
    name: "Hemmingway 1.5 27B IQ4R-S + MTP",
    family: "Qwen 3.8",
    paramsLabel: "27B",
    totalParamsB: 27,
    activeParamsB: 27,
    isMoe: false,
    quant: "IQ4R-S",
    sizeGiB: 14.3,
    category: "coding",
    drafter: "MTP",
    repoId: "gostar77/hemmingway-1.5-iq4r-s-tool-tail-mtp-gptq",
    maxCtx: 65536,
    kvRecommended: "i4r",
    notes: "Tool-calling fine-tune of 27B with GPTQ IQ4R-S + MTP speculative head.",
  },
  {
    id: "hf:davetha/Qwen4-35B-A3B-Radiance-IQ4R-V4-DFlash2",
    name: "Qwen 4 35B-A3B IQ4R-V4 + DFlash2",
    family: "Qwen 4",
    paramsLabel: "35B-A3B",
    totalParamsB: 35,
    activeParamsB: 3.1,
    isMoe: true,
    quant: "IQ4R-V4",
    sizeGiB: 17.8,
    category: "moe",
    drafter: "DFlash2",
    repoId: "davetha/Qwen4-35B-A3B-Radiance-IQ4R-V4-DFlash2",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "Compact Qwen 4 35B MoE container with DFlash2 drafter; near all-VRAM with small MoE spill.",
  },
  {
    id: "hf:gostar77/qwen4-35b-a3b-iq5r-df2",
    name: "Qwen 4 35B-A3B IQ5R + DFlash2",
    family: "Qwen 4",
    paramsLabel: "35B-A3B",
    totalParamsB: 35,
    activeParamsB: 3.1,
    isMoe: true,
    quant: "IQ5R",
    sizeGiB: 21.5,
    category: "moe",
    drafter: "DFlash2",
    repoId: "gostar77/qwen4-35b-a3b-iq5r-df2",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "Balanced 5-bit Qwen 4 MoE with DFlash2 drafter & expert-tiered host pool.",
  },
  {
    id: "hf:gostar77/qwen4-35b-a3b-iq6r-df2",
    name: "Qwen 4 35B-A3B IQ6R + DFlash2",
    family: "Qwen 4",
    paramsLabel: "35B-A3B",
    totalParamsB: 35,
    activeParamsB: 3.1,
    isMoe: true,
    quant: "IQ6R",
    sizeGiB: 25.0,
    category: "moe",
    drafter: "DFlash2",
    repoId: "gostar77/qwen4-35b-a3b-iq6r-df2",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "High-precision 6-bit Qwen 4 MoE + DFlash2 (benchmarked with expert_tiered).",
    benchKey: "radiance-qwen4-iq6r-df2",
    localAliasId: "qwen4-df2",
    hasVision: true,
  },
  {
    id: "hf:StillDeadcode/qwen4-35b-a3b-iq8r-rtn",
    name: "Qwen 4 35B-A3B IQ8R-RTN",
    family: "Qwen 4",
    paramsLabel: "35B-A3B",
    totalParamsB: 35,
    activeParamsB: 3.1,
    isMoe: true,
    quant: "IQ8R",
    sizeGiB: 34.5,
    category: "moe",
    drafter: "MTP",
    repoId: "StillDeadcode/qwen4-35b-a3b-iq8r-rtn",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "Official 8-bit RTN Qwen 4 MoE container; heavy host RAM pool required.",
  },
  {
    id: "hf:StillDeadcode/qwen3.6-35b-a3b-iq8r",
    name: "Qwen 3.6 35B-A3B IQ8R",
    family: "Qwen 3.6",
    paramsLabel: "35B-A3B",
    totalParamsB: 35,
    activeParamsB: 3.1,
    isMoe: true,
    quant: "IQ8R",
    sizeGiB: 34.2,
    category: "moe",
    drafter: "MTP",
    repoId: "StillDeadcode/qwen3.6-35b-a3b-iq8r",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "Official Qwen 3.6 35B-A3B MoE IQ8R + MTP.",
  },
  {
    id: "hf:StillDeadcode/qwen3.8-next-flash-iqr-v4",
    name: "Qwen 3.8 Flash-Next IQR-V4",
    family: "Qwen 3.8 Flash",
    paramsLabel: "Flash-MoE",
    totalParamsB: 30,
    activeParamsB: 3.0,
    isMoe: true,
    quant: "IQR-V4",
    sizeGiB: 15.2,
    category: "moe",
    drafter: "MTP",
    repoId: "StillDeadcode/qwen3.8-next-flash-iqr-v4",
    maxCtx: 131072,
    kvRecommended: "i8",
    hasVision: true,
    supportsKvStreaming: true,
    notes: "Official Flash-Next IQR-V4 MoE with vision, QSA sparse attention & MTP.",
  },
  {
    id: "hf:gostar77/qwen3.8-flash-next-iq5r-v4-u5-w5-bf16ple",
    name: "Qwen 3.8 Flash-Next IQ5R BF16-PLE",
    family: "Qwen 3.8 Flash",
    paramsLabel: "Flash-MoE",
    totalParamsB: 30,
    activeParamsB: 3.0,
    isMoe: true,
    quant: "IQ5R",
    sizeGiB: 18.8,
    category: "moe",
    drafter: "MTP",
    repoId: "gostar77/qwen3.8-flash-next-iq5r-v4-u5-w5-bf16ple",
    maxCtx: 131072,
    kvRecommended: "i8",
    hasVision: true,
    supportsKvStreaming: true,
    notes: "5-bit Flash-Next MoE with QSA KV streaming + full BF16 per-layer embeddings.",
  },

  // Gemma 3 & 4
  {
    id: "hf:keptn/gemma4-12b-exl3",
    name: "Gemma 4 12B EXL3-V3",
    family: "Gemma 4",
    paramsLabel: "12B",
    totalParamsB: 12,
    activeParamsB: 12,
    isMoe: false,
    quant: "EXL3-V3",
    sizeGiB: 7.4,
    category: "vision",
    drafter: "DFlash2",
    repoId: "keptn/gemma4-12b-exl3",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "EXL3-V3 Gemma 4 12B multimodal — leaves plenty of 64K KV headroom on 16 GB GPU.",
  },
  {
    id: "hf:keptn/gemma4-31b-exl3",
    name: "Gemma 4 31B EXL3-V3",
    family: "Gemma 4",
    paramsLabel: "31B",
    totalParamsB: 31,
    activeParamsB: 31,
    isMoe: false,
    quant: "EXL3-V3",
    sizeGiB: 17.6,
    category: "vision",
    drafter: "DFlash2",
    repoId: "keptn/gemma4-31b-exl3",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "Large dense 31B Gemma 4 EXL3-V3 (tight/hybrid on single 16 GB card).",
  },
  {
    id: "hf:StillDeadcode/translategemma-27b-i8",
    name: "TranslateGemma 27B IQ8R",
    family: "Gemma 3",
    paramsLabel: "27B",
    totalParamsB: 27,
    activeParamsB: 27,
    isMoe: false,
    quant: "IQ8R",
    sizeGiB: 27.9,
    category: "general",
    drafter: "none",
    repoId: "StillDeadcode/translategemma-27b-i8",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "Official 8-bit TranslateGemma 27B container.",
  },
  {
    id: "hf:FrancyPantz/medgemma-2-26b-a4b-it-radiance-i8",
    name: "MedGemma 2 26B-A4B i8",
    family: "Gemma 4",
    paramsLabel: "26B-A4B",
    totalParamsB: 26,
    activeParamsB: 4.0,
    isMoe: true,
    quant: "IQ8R",
    sizeGiB: 26.2,
    category: "moe",
    drafter: "none",
    repoId: "FrancyPantz/medgemma-2-26b-a4b-it-radiance-i8",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "Gemma 4 26B-A4B medical MoE quantized to i8.",
  },

  // GLM-5.3 / DeepSeek-V4.1 / ERNIE-5.5
  {
    id: "hf:animusnull/glm-5.3-flash-iqr-v4",
    name: "GLM-5.3-Flash IQR-V4",
    family: "GLM-5.3",
    paramsLabel: "Flash",
    totalParamsB: 9,
    activeParamsB: 9,
    isMoe: false,
    quant: "IQR-V4",
    sizeGiB: 5.8,
    category: "vision",
    drafter: "none",
    repoId: "animusnull/glm-5.3-flash-iqr-v4",
    maxCtx: 131072,
    kvRecommended: "i8",
    hasVision: true,
    supportsKvStreaming: true,
    notes: "GLM-5.3-Flash multimodal IQR-V4 (plugin/glm RDNA4 + MLA KV streaming).",
  },
  {
    id: "hf:AustinM731/glm-5.3-flash-iqr-v4-mtp",
    name: "GLM-5.3-Flash IQR-V4 + MTP",
    family: "GLM-5.3",
    paramsLabel: "Flash",
    totalParamsB: 9,
    activeParamsB: 9,
    isMoe: false,
    quant: "IQR-V4",
    sizeGiB: 6.4,
    category: "coding",
    drafter: "MTP",
    repoId: "AustinM731/glm-5.3-flash-iqr-v4-mtp",
    maxCtx: 131072,
    kvRecommended: "i8",
    hasVision: true,
    supportsKvStreaming: true,
    notes: "GLM-5.3-Flash IQR-V4 with MTP drafter — fits 100% GPU with huge context.",
  },
  {
    id: "hf:bakon3/DeepSeek-V4.1-Flash-1017-uncensored-rad",
    name: "DeepSeek-V4.1-Flash Uncensored",
    family: "DeepSeek-V4.1",
    paramsLabel: "Flash-MoE",
    totalParamsB: 32,
    activeParamsB: 3.5,
    isMoe: true,
    quant: "IQR-V4",
    sizeGiB: 16.4,
    category: "moe",
    drafter: "DSpark",
    repoId: "bakon3/DeepSeek-V4.1-Flash-1017-uncensored-rad",
    maxCtx: 131072,
    kvRecommended: "i8",
    hasVision: true,
    supportsKvStreaming: true,
    notes: "DeepSeek-V4.1-Flash vision + MLA KV streaming + DSpark pre-built .rad.",
  },
  {
    id: "hf:gostar77/ERNIE-5.5-Flash-Preview-radiance",
    name: "ERNIE-5.5-Flash Native + DSpark",
    family: "ERNIE-5.5",
    paramsLabel: "Flash-MoE",
    totalParamsB: 28,
    activeParamsB: 3.2,
    isMoe: true,
    quant: "NATIVE",
    sizeGiB: 14.8,
    category: "moe",
    drafter: "DSpark",
    repoId: "gostar77/ERNIE-5.5-Flash-Preview-radiance",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "ERNIE-5.5-Flash-Preview native Empyrean container + DSpark.",
  },
  {
    id: "hf:gostar77/ernie-5.5-flash-iq8r-dspark-radiance",
    name: "ERNIE-5.5-Flash IQ8R + DSpark",
    family: "ERNIE-5.5",
    paramsLabel: "Flash-MoE",
    totalParamsB: 28,
    activeParamsB: 3.2,
    isMoe: true,
    quant: "IQ8R",
    sizeGiB: 27.6,
    category: "moe",
    drafter: "DSpark",
    repoId: "gostar77/ernie-5.5-flash-iq8r-dspark-radiance",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "ERNIE-5.5-Flash 8-bit container with DSpark drafter.",
  },

  // OpenAI GPT-OSS
  {
    id: "hf:AustinM731/gpt-oss-20b-iq4r-v4",
    name: "GPT-OSS 20B IQ4R-V4",
    family: "GPT-OSS",
    paramsLabel: "20B-A3.6B",
    totalParamsB: 21,
    activeParamsB: 3.6,
    isMoe: true,
    quant: "IQ4R-V4",
    sizeGiB: 11.9,
    category: "coding",
    drafter: "none",
    repoId: "AustinM731/gpt-oss-20b-iq4r-v4",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "32E top-4 Harmony reasoning MoE; fits 100% on 16 GB GPU.",
  },
  {
    id: "hf:AustinM731/gpt-oss-120b-iq4r-v4",
    name: "GPT-OSS 120B IQ4R-V4",
    family: "GPT-OSS",
    paramsLabel: "120B-A5.1B",
    totalParamsB: 120,
    activeParamsB: 5.1,
    isMoe: true,
    quant: "IQ4R-V4",
    sizeGiB: 63.0,
    category: "moe",
    drafter: "none",
    repoId: "AustinM731/gpt-oss-120b-iq4r-v4",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "128E top-4 MoE; requires >64 GB system RAM for expert offload.",
  },

  // Nemotron / Ling / Inkling / Flint / MiniCPM / Spark / Muse / Hy
  {
    id: "hf:StillDeadcode/inkling-2-mini-iq4r-v4",
    name: "Inkling 2 Mini IQ4R-V4",
    family: "Inkling",
    paramsLabel: "8B",
    totalParamsB: 8,
    activeParamsB: 8,
    isMoe: false,
    quant: "IQ4R-V4",
    sizeGiB: 5.1,
    category: "vision",
    drafter: "DFlash2",
    repoId: "StillDeadcode/inkling-2-mini-iq4r-v4",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "Fast compact vision + DFlash2 model; massive VRAM headroom.",
  },
  {
    id: "hf:keptn/nemotron-3.5-bolt-e4b-exl3",
    name: "Nemotron-3.5-Bolt E4B EXL3",
    family: "Nemotron",
    paramsLabel: "4.5B",
    totalParamsB: 4.5,
    activeParamsB: 4.5,
    isMoe: false,
    quant: "EXL3-V3",
    sizeGiB: 3.1,
    category: "general",
    drafter: "none",
    repoId: "keptn/nemotron-3.5-bolt-e4b-exl3",
    maxCtx: 131072,
    kvRecommended: "i8",
    notes: "Compact Nemotron-3.5-Bolt E4B EXL3 container.",
  },
  {
    id: "hf:StillDeadcode/flint-iq8r",
    name: "Recursive Flint IQ8R",
    family: "Flint",
    paramsLabel: "7B",
    totalParamsB: 7,
    activeParamsB: 7,
    isMoe: false,
    quant: "IQ8R",
    sizeGiB: 7.5,
    category: "general",
    drafter: "none",
    repoId: "StillDeadcode/flint-iq8r",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "Official Recursive Flint 8-bit container.",
  },
  {
    id: "hf:StillDeadcode/ling-3.0-tiny-iq8r",
    name: "Ling-3.0-Tiny IQ8R",
    family: "Ling",
    paramsLabel: "16B-A2.7B",
    totalParamsB: 16,
    activeParamsB: 2.7,
    isMoe: true,
    quant: "IQ8R",
    sizeGiB: 9.2,
    category: "moe",
    drafter: "none",
    repoId: "StillDeadcode/ling-3.0-tiny-iq8r",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "Sparse Ling-3.0-Tiny IQ8R — fits 100% GPU with fast decode.",
  },
  {
    id: "hf:StillDeadcode/minicpm5-2b-iq8r",
    name: "MiniCPM5-2B IQ8R",
    family: "MiniCPM",
    paramsLabel: "2B",
    totalParamsB: 2.4,
    activeParamsB: 2.4,
    isMoe: false,
    quant: "IQ8R",
    sizeGiB: 3.0,
    category: "general",
    drafter: "DSpark",
    repoId: "StillDeadcode/minicpm5-2b-iq8r",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "Ultra-fast MiniCPM5-2B IQ8R + DSpark.",
  },
  {
    id: "hf:gostar77/spark-x2.6-4b-radiance",
    name: "Spark X2.6 4B (DSpark)",
    family: "Spark",
    paramsLabel: "4B",
    totalParamsB: 4,
    activeParamsB: 4,
    isMoe: false,
    quant: "BF16",
    sizeGiB: 8.1,
    category: "general",
    drafter: "DSpark",
    repoId: "gostar77/spark-x2.6-4b-radiance",
    maxCtx: 32768,
    kvRecommended: "i8",
    notes: "Spark X2.6 4B BF16 + DSpark.",
  },
  {
    id: "hf:gostar77/muse-glimmer-30b-iq4r-s-v4-radiance",
    name: "Meta Muse Glimmer 30B IQ4R-S-V4",
    family: "Muse",
    paramsLabel: "30B-A3B",
    totalParamsB: 30,
    activeParamsB: 3.3,
    isMoe: true,
    quant: "IQ4R-S",
    sizeGiB: 15.8,
    category: "vision",
    drafter: "DFlash2",
    repoId: "gostar77/muse-glimmer-30b-iq4r-s-v4-radiance",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "Vision/video multimodal MoE + DFlash2.",
  },
  {
    id: "hf:StillDeadcode/muse-glimmer-30b-iq8r-dflash",
    name: "Meta Muse Glimmer 30B IQ8R + DFlash2",
    family: "Muse",
    paramsLabel: "30B-A3B",
    totalParamsB: 30,
    activeParamsB: 3.3,
    isMoe: true,
    quant: "IQ8R",
    sizeGiB: 31.0,
    category: "vision",
    drafter: "DFlash2",
    repoId: "StillDeadcode/muse-glimmer-30b-iq8r-dflash",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "Full 8-bit Muse Glimmer 30B dense multimodal + DFlash2 (exceeds 16 GiB VRAM — spills over PCIe unless IQ3R + vision in RAM).",
  },
  {
    id: "hf:gostar77/hy-memory-30b-a3b-radiance",
    name: "Hy-Memory 30B-A3B",
    family: "Hy-Memory",
    paramsLabel: "30B-A3B",
    totalParamsB: 30,
    activeParamsB: 3.0,
    isMoe: true,
    quant: "IQ4R-V4",
    sizeGiB: 16.5,
    category: "moe",
    drafter: "none",
    repoId: "gostar77/hy-memory-30b-a3b-radiance",
    maxCtx: 65536,
    kvRecommended: "i8",
    notes: "Hy-Memory 30B-A3B MoE container.",
  },

  // OCR / Image / Audio
  {
    id: "hf:Aijuus/unlimited-ocr-bf16",
    name: "Unlimited-OCR BF16",
    family: "OCR",
    paramsLabel: "3B",
    totalParamsB: 3,
    activeParamsB: 3,
    isMoe: false,
    quant: "BF16",
    sizeGiB: 6.1,
    category: "media",
    drafter: "none",
    repoId: "Aijuus/unlimited-ocr-bf16",
    maxCtx: 32768,
    kvRecommended: "bf16",
    notes: "Document & OCR specialist checkpoint.",
  },
  {
    id: "hf:StillDeadcode/radiance-qwen-image-2.1-turbo-iq8r",
    name: "Qwen-Image 2.1 Turbo IQ8R",
    family: "Image",
    paramsLabel: "DiT",
    totalParamsB: 7,
    activeParamsB: 7,
    isMoe: false,
    quant: "IQ8R",
    sizeGiB: 8.8,
    category: "media",
    drafter: "none",
    repoId: "StillDeadcode/radiance-qwen-image-2.1-turbo-iq8r",
    maxCtx: 4096,
    kvRecommended: "bf16",
    notes: "Serves /v1/images/* image generation.",
  },
  {
    id: "hf:StillDeadcode/radiance-flux-3-klein-iq8r",
    name: "FLUX.3 [klein] IQ8R",
    family: "Image",
    paramsLabel: "DiT",
    totalParamsB: 8,
    activeParamsB: 8,
    isMoe: false,
    quant: "IQ8R",
    sizeGiB: 9.1,
    category: "media",
    drafter: "none",
    repoId: "StillDeadcode/radiance-flux-3-klein-iq8r",
    maxCtx: 4096,
    kvRecommended: "bf16",
    notes: "FLUX.3 klein /v1/images/* container.",
  },
  {
    id: "hf:gostar77/ming-3.0-tts-0.5b-bf16-radiance",
    name: "Ming-3.0-TTS 0.5B BF16",
    family: "Speech",
    paramsLabel: "0.5B",
    totalParamsB: 0.5,
    activeParamsB: 0.5,
    isMoe: false,
    quant: "BF16",
    sizeGiB: 1.2,
    category: "media",
    drafter: "none",
    repoId: "gostar77/ming-3.0-tts-0.5b-bf16-radiance",
    maxCtx: 4096,
    kvRecommended: "bf16",
    notes: "Streaming voice design & zero-shot cloning (/v1/audio/speech).",
  },
  {
    id: "hf:StillDeadcode/minimax-music3-bf16",
    name: "MiniMax-Music3 BF16",
    family: "Music",
    paramsLabel: "Audio",
    totalParamsB: 3,
    activeParamsB: 3,
    isMoe: false,
    quant: "BF16",
    sizeGiB: 6.4,
    category: "media",
    drafter: "none",
    repoId: "StillDeadcode/minimax-music3-bf16",
    maxCtx: 4096,
    kvRecommended: "bf16",
    notes: "44.1 kHz stereo music synthesis (/v1/audio/speech).",
  },
]

export function detectHardwareProfile(tel?: TelemetrySnapshot): HardwareProfile {
  const vramTotalBytes = tel?.vramTotalBytes && tel.vramTotalBytes > 0 ? tel.vramTotalBytes : 17095983104
  const vramUsedBytes = tel?.vramUsedBytes && tel.vramUsedBytes >= 0 ? tel.vramUsedBytes : 0
  const vramTotalGiB = Number((vramTotalBytes / 1024 ** 3).toFixed(2))
  const vramFreeGiB = Number((Math.max(0, vramTotalBytes - vramUsedBytes) / 1024 ** 3).toFixed(2))
  const ramTotalGiB = Number((totalmem() / 1024 ** 3).toFixed(1))
  const ramFreeGiB = Number((freemem() / 1024 ** 3).toFixed(1))
  const bwOverride = Number(process.env.RADIANCE_GPU_BW_GBS || 0)
  const gpuBwGBs = Number.isFinite(bwOverride) && bwOverride > 10 ? bwOverride : 284.1

  return {
    gpuName: "AMD Radeon RX 9060 XT",
    vramTotalGiB,
    vramFreeGiB,
    ramTotalGiB,
    ramFreeGiB,
    gpuBwGBs,
    cpuCores: Math.max(1, cpus().length),
    backend: "Empyrean HIP (gfx1200)",
  }
}

export function parseBenchDecodeRangeMid(rangeStr?: string): number | null {
  if (!rangeStr) return null
  const nums = rangeStr.match(/\d+(?:\.\d+)?/g)?.map(Number).filter((n) => Number.isFinite(n) && n > 0)
  if (!nums || nums.length === 0) return null
  if (nums.length === 1) return nums[0]!
  return Number(((nums[0]! + nums[1]!) / 2).toFixed(1))
}

function estimateBytesPerParam(format: string): number {
  const f = format.toLowerCase()
  if (f.includes("bf16") || f.includes("f16") || f.includes("fp16")) return 2.0
  if (f.includes("i8") || f.includes("iq8") || f.includes("w8") || f.includes("q8")) return 1.05
  if (f.includes("iq6") || f.includes("q6")) return 0.82
  if (f.includes("iq5") || f.includes("q5") || f.includes("w5")) return 0.70
  if (f.includes("w4") || f.includes("iq4") || f.includes("q4") || f.includes("iqr-v4")) return 0.56
  if (f.includes("iq3") || f.includes("q3") || f.includes("exl3")) return 0.45
  if (f.includes("iq2") || f.includes("q2")) return 0.34
  return 0.65
}

function estimateParamsFromName(name: string, sizeGiB: number, format: string): {
  totalB: number
  activeB: number
  isMoe: boolean
  paramsLabel: string
} {
  const moeMatch = name.match(/(\d+(?:\.\d+)?)\s*B[-_ ]*A(\d+(?:\.\d+)?)\s*B?/i)
  if (moeMatch) {
    const totalB = Number(moeMatch[1])
    const activeB = Number(moeMatch[2])
    return { totalB, activeB, isMoe: true, paramsLabel: `${moeMatch[1]}B-A${moeMatch[2]}B` }
  }
  const denseMatch = name.match(/(\d+(?:\.\d+)?)\s*B/i)
  if (denseMatch) {
    const totalB = Number(denseMatch[1])
    const isMoe = /moe|mixtral|deepseek|ernie|glm|flash-next/i.test(name)
    const activeB = isMoe ? Number(Math.max(2.5, totalB * 0.11).toFixed(1)) : totalB
    return { totalB, activeB, isMoe, paramsLabel: isMoe ? `${denseMatch[1]}B-MoE` : `${denseMatch[1]}B` }
  }
  if (/lfm-?3/i.test(name)) {
    return { totalB: 1.7, activeB: 1.7, isMoe: false, paramsLabel: "1.7B" }
  }
  const bpp = estimateBytesPerParam(format)
  const inferredB = Math.max(0.5, Number((sizeGiB / bpp).toFixed(1)))
  return { totalB: inferredB, activeB: inferredB, isMoe: false, paramsLabel: `~${Math.round(inferredB)}B` }
}

function estimateTargetFormatFromRecipe(recipeName: string | undefined, srcFormat: string): string {
  if (!recipeName || recipeName === "(pack-as-is)") return srcFormat === "HF" || !srcFormat ? "BF16" : srcFormat
  const r = recipeName.toLowerCase()
  if (r.includes("w4a8") && r.includes("df2")) return "W4A8+DF2"
  if (r.includes("w4a8")) return "W4A8"
  if (r.includes("iq4r-v4")) return "IQR-V4"
  if (r.includes("iq4r-s")) return "IQ4R-S"
  if (r.includes("iq6r") && r.includes("df2")) return "IQ6R+DF2"
  if (r.includes("iq6r")) return "IQ6R"
  if (r.includes("iq8r")) return "IQ8R"
  if (r.includes("iqr-v4")) return "IQR-V4"
  if (r.includes("w4")) return "W4"
  if (r.includes("w8")) return "W8"
  if (r.includes("bf16")) return "BF16"
  return recipeName.replace(/\.recipe$/, "")
}

export interface FitScoreInput {
  sizeGiB: number
  totalParamsB: number
  activeParamsB: number
  isMoe: boolean
  format: string
  drafter: string
  modelMaxCtx: number
  targetCtx: number
  compatible: boolean
  measuredDecodeMid?: number | null
  tuned?: boolean
  hasVision?: boolean
  supportsKvStreaming?: boolean
  allowMmapPaged?: boolean
}

export interface FitScoreOutput {
  score: number
  qualityScore: number
  speedScore: number
  fitScore: number
  contextScore: number
  fitLevel: FitLevel
  runMode: RunMode
  estMemGiB: number
  estVramGiB: number
  estRamGiB: number
  memPctOfVram: number
  estTps: number
  appliedTechniques: string[]
}

export function scoreModelFit(
  input: FitScoreInput,
  hw: HardwareProfile,
): FitScoreOutput {
  const tuned = input.tuned !== false
  if (!input.compatible) {
    return {
      score: 0,
      qualityScore: 0,
      speedScore: 0,
      fitScore: 0,
      contextScore: 0,
      fitLevel: "Too Tight",
      runMode: "Too Tight",
      estMemGiB: Number(input.sizeGiB.toFixed(1)),
      estVramGiB: 0,
      estRamGiB: 0,
      memPctOfVram: 0,
      estTps: 0,
      appliedTechniques: [],
    }
  }

  const appliedTechniques: string[] = []
  const effCtx = Math.min(input.targetCtx, Math.max(4096, input.modelMaxCtx || 65536))
  const fmtLower = input.format.toLowerCase()
  const rawKvPer64K = input.totalParamsB <= 6 ? 1.45 : 3.1
  const tunedKvPer64K =
    input.totalParamsB <= 6
      ? 0.65
      : fmtLower.includes("i4") || fmtLower.includes("iqr-v4")
        ? 0.95
        : fmtLower.includes("bf16")
          ? 2.8
          : 1.55

  const rawKvGiB = rawKvPer64K * (effCtx / 65536)
  let kvGiB = Number(((tuned ? tunedKvPer64K : rawKvPer64K) * (effCtx / 65536)).toFixed(2))
  if (tuned && rawKvGiB - kvGiB >= 0.4) {
    appliedTechniques.push(fmtLower.includes("i4") || fmtLower.includes("iqr-v4") ? "KV-i4r" : "KV-i8")
  }

  // Untuned runs leave multimodal vision encoders resident in GPU VRAM instead of RAM
  const hasVis = Boolean(input.hasVision)
  const visionVramPenalty = hasVis && !tuned ? 1.15 : 0
  if (hasVis && tuned) {
    appliedTechniques.push("Vision→RAM")
  }

  const weightGiB = Math.max(0.4, input.sizeGiB) + visionVramPenalty
  const gpuBudgetGiB = Math.max(4.0, hw.vramTotalGiB - 0.35)
  const hostBudgetGiB = hw.ramTotalGiB * 0.88

  // QSA / MLA host-streamed KV frees VRAM for experts on dense-pressure/MoE runs
  if (
    tuned &&
    input.supportsKvStreaming &&
    effCtx > 8192 &&
    (input.isMoe || weightGiB + kvGiB > gpuBudgetGiB * 0.72)
  ) {
    kvGiB = Number((tunedKvPer64K * (8192 / 65536)).toFixed(2))
    appliedTechniques.push("QSA kv-resident:8192")
  }

  const totalNeededGiB = weightGiB + kvGiB
  let runMode: RunMode = "Too Tight"
  let estVramGiB = totalNeededGiB
  let estRamGiB = 0

  if (totalNeededGiB <= gpuBudgetGiB) {
    runMode = "GPU"
    estVramGiB = totalNeededGiB
    estRamGiB = 0
  } else if (input.isMoe) {
    const pinFraction = tuned ? 0.48 : 0.78
    const gpuShare = Math.min(
      gpuBudgetGiB - 0.2,
      Math.max(weightGiB * pinFraction + kvGiB, input.activeParamsB * 1.1 + kvGiB),
    )
    const ramShare = Math.max(0, totalNeededGiB - gpuShare)
    if (gpuShare <= gpuBudgetGiB && gpuShare + ramShare <= gpuBudgetGiB + hostBudgetGiB) {
      runMode = "MoE"
      estVramGiB = gpuShare
      estRamGiB = ramShare
      if (tuned) appliedTechniques.push("expert_tiered")
    } else if (input.allowMmapPaged && gpuShare <= gpuBudgetGiB) {
      runMode = "MoE"
      estVramGiB = gpuShare
      estRamGiB = Math.min(ramShare, hostBudgetGiB)
      if (tuned) appliedTechniques.push("mmap-paged")
    }
  } else if (totalNeededGiB <= gpuBudgetGiB + hostBudgetGiB) {
    runMode = "Hybrid"
    estVramGiB = gpuBudgetGiB - 0.4
    estRamGiB = totalNeededGiB - estVramGiB
  }

  const ratio = totalNeededGiB / gpuBudgetGiB
  const totalSysRatio = totalNeededGiB / (gpuBudgetGiB + hostBudgetGiB)

  let fitLevel: FitLevel = "Too Tight"
  let fitScore = 10
  if (runMode === "GPU") {
    if (ratio <= 0.85) {
      fitLevel = "Perfect"
      fitScore = Math.round(92 + (1 - ratio / 0.85) * 8)
    } else {
      fitLevel = "Good"
      fitScore = Math.round(78 + ((1 - ratio) / 0.15) * 12)
    }
  } else if (runMode === "MoE") {
    if (appliedTechniques.includes("mmap-paged") || estRamGiB >= hostBudgetGiB * 0.99) {
      fitLevel = "Marginal"
      fitScore = 48
    } else if (estRamGiB <= Math.min(18, hostBudgetGiB * 0.72)) {
      fitLevel = "Good"
      fitScore = Math.round(72 - Math.min(16, (estRamGiB / Math.max(1, hostBudgetGiB)) * 22))
    } else if (totalSysRatio <= 0.96) {
      fitLevel = "Marginal"
      fitScore = 52
    } else {
      runMode = "Too Tight"
      fitLevel = "Too Tight"
      fitScore = 15
    }
  } else if (runMode === "Hybrid") {
    fitLevel = "Marginal"
    fitScore = estRamGiB <= Math.min(14, hostBudgetGiB * 0.55) ? 44 : 28
  }

  const drafterBoost =
    input.drafter === "DFlash2"
      ? 2.6
      : input.drafter === "MTP" || input.drafter === "DSpark"
        ? 2.1
        : 1.0

  const activeWeightGiB = Math.max(
    1.1,
    input.isMoe ? weightGiB * (input.activeParamsB / Math.max(1, input.totalParamsB)) : weightGiB,
  )

  const cpuTailBoost =
    tuned && runMode === "MoE" && (fmtLower.includes("iq8") || fmtLower.includes("i8")) ? 1.22 : 1.0
  if (cpuTailBoost > 1.0) appliedTechniques.push("CPU-tail")

  const kernelTuneFactor = tuned ? 1.0 : 0.84
  if (tuned && runMode !== "Too Tight") appliedTechniques.push("rad-tune gfx1200")

  let estTps = 0
  if (input.measuredDecodeMid && input.measuredDecodeMid > 0) {
    estTps = tuned ? input.measuredDecodeMid : Number((input.measuredDecodeMid * 0.80).toFixed(1))
  } else if (runMode === "GPU") {
    estTps = Number(
      Math.min(260, (hw.gpuBwGBs / activeWeightGiB) * 0.74 * drafterBoost * kernelTuneFactor).toFixed(1),
    )
  } else if (runMode === "MoE") {
    const moeEff = tuned ? 0.24 : 0.16
    const spillPenalty = Math.max(0.18, 1 - estRamGiB / Math.max(12, weightGiB * 1.4))
    estTps = Number(
      Math.max(
        6,
        Math.min(95, (hw.gpuBwGBs / activeWeightGiB) * moeEff * spillPenalty * drafterBoost * cpuTailBoost),
      ).toFixed(1),
    )
  } else if (runMode === "Hybrid") {
    estTps = Number(Math.max(4, Math.min(34, (hw.gpuBwGBs / weightGiB) * (tuned ? 0.14 : 0.10))).toFixed(1))
  }

  const scaleBase = Math.min(72, 34 + Math.log2(Math.max(1.5, input.totalParamsB)) * 8.2)
  const quantBonus =
    fmtLower.includes("bf16") || fmtLower.includes("iq8") || fmtLower.includes("native")
      ? 24
      : fmtLower.includes("iq6") || fmtLower.includes("q6")
        ? 21
        : fmtLower.includes("iq5") || fmtLower.includes("q5")
          ? 18
          : fmtLower.includes("iq4") || fmtLower.includes("iqr-v4") || fmtLower.includes("w4")
            ? 15
            : fmtLower.includes("exl3") || fmtLower.includes("iq3")
              ? 12
              : 8
  const qualityScore = Math.max(20, Math.min(99, Math.round(scaleBase + quantBonus)))
  const speedScore =
    estTps <= 0 ? 0 : Math.max(10, Math.min(100, Math.round(Math.min(100, (estTps / 110) * 100))))
  const contextScore = Math.max(
    25,
    Math.min(100, Math.round((Math.min(effCtx, 65536) / 65536) * 85 + (input.modelMaxCtx >= 131072 ? 15 : 0))),
  )

  const composite =
    runMode === "Too Tight"
      ? Number(Math.min(24, qualityScore * 0.2 + fitScore * 0.4).toFixed(1))
      : Number((qualityScore * 0.35 + speedScore * 0.30 + fitScore * 0.25 + contextScore * 0.10).toFixed(1))

  return {
    score: composite,
    qualityScore,
    speedScore,
    fitScore,
    contextScore,
    fitLevel,
    runMode,
    estMemGiB: Number(totalNeededGiB.toFixed(1)),
    estVramGiB: Number(estVramGiB.toFixed(1)),
    estRamGiB: Number(estRamGiB.toFixed(1)),
    memPctOfVram: Math.min(999, Math.round((estVramGiB / hw.vramTotalGiB) * 100)),
    estTps,
    appliedTechniques,
  }
}

export function computeDualFit(input: FitScoreInput, hw: HardwareProfile, tunedMode: boolean) {
  const rawScored = scoreModelFit({ ...input, tuned: false }, hw)
  const tunedScored = scoreModelFit({ ...input, tuned: true }, hw)
  const active = tunedMode ? tunedScored : rawScored
  return {
    ...active,
    untunedScore: rawScored.score,
    untunedFitLevel: rawScored.fitLevel,
    untunedRunMode: rawScored.runMode,
    untunedMemGiB: rawScored.estMemGiB,
    tunedFitLevel: tunedScored.fitLevel,
    tunedRunMode: tunedScored.runMode,
    scoreDelta: Number((tunedScored.score - rawScored.score).toFixed(1)),
    vramSavedGiB: Number(Math.max(0, rawScored.estMemGiB - tunedScored.estMemGiB).toFixed(1)),
    appliedTechniques: tunedMode ? tunedScored.appliedTechniques : [],
  }
}

export function buildUnifiedFitCatalog(opts: {
  hw: HardwareProfile
  presets: PresetItem[]
  convertSources: ConvertSource[]
  recipes: RecipeItem[]
  scorecard: BenchContender[]
  hfHits?: HfSearchHit[]
  targetCtx: number
  tunedMode?: boolean
}): UnifiedFitEntry[] {
  const { hw, presets, convertSources, recipes, scorecard, hfHits = [], targetCtx, tunedMode = true } = opts
  const benchByKey = new Map(scorecard.map((s) => [s.label, s]))
  const recipesByName = new Map(recipes.map((r) => [r.name, r]))
  const entries: UnifiedFitEntry[] = []
  const seenRepos = new Set<string>()
  const matchedLocalPresetIds = new Set<string>()

  // 1. Official Empyrean HF Catalog (StillDeadcode/radiance README + community .rad repos)
  for (const spec of OFFICIAL_RADIANCE_HF_CATALOG) {
    seenRepos.add(spec.repoId.toLowerCase())
    const repoLeaf = spec.repoId.split("/")[1]?.toLowerCase() ?? ""
    const localPreset = presets.find((p) => {
      if (spec.localAliasId && p.id === spec.localAliasId) return true
      const base = basename(p.radPath, ".rad").toLowerCase()
      return base === repoLeaf || p.modelId.toLowerCase() === repoLeaf
    })
    if (localPreset) matchedLocalPresetIds.add(localPreset.id)

    const bench = spec.benchKey ? benchByKey.get(spec.benchKey) : undefined
    const measuredMid = parseBenchDecodeRangeMid(bench?.decodeRange ?? localPreset?.benchDecode)
    const sizeGiB = localPreset?.sizeGiB ?? spec.sizeGiB

    const scored = computeDualFit(
      {
        sizeGiB,
        totalParamsB: spec.totalParamsB,
        activeParamsB: spec.activeParamsB,
        isMoe: spec.isMoe,
        format: spec.quant,
        drafter: spec.drafter,
        modelMaxCtx: spec.maxCtx,
        targetCtx,
        compatible: true,
        measuredDecodeMid: measuredMid,
        hasVision: spec.hasVision || spec.category === "vision",
        supportsKvStreaming: spec.supportsKvStreaming,
        allowMmapPaged: Boolean(localPreset),
      },
      hw,
      tunedMode,
    )

    entries.push({
      id: spec.id,
      name: spec.name,
      family: spec.family,
      sourceKind: "rad-hf",
      sourceLabel: localPreset ? `✓ ${localPreset.driveLabel || "Local"}` : "HF .rad",
      paramsLabel: spec.paramsLabel,
      totalParamsB: spec.totalParamsB,
      activeParamsB: spec.activeParamsB,
      isMoe: spec.isMoe,
      format: spec.quant,
      drafter: spec.drafter,
      category: spec.category,
      installed: Boolean(localPreset),
      compatible: true,
      ...scored,
      targetCtx: Math.min(targetCtx, spec.maxCtx),
      notes: spec.notes,
      repoId: spec.repoId,
      presetId: localPreset?.id,
      radPath: localPreset?.radPath,
    })
  }

  // 2. Any extra local .rad containers found on PC/SSDs not already in OFFICIAL_RADIANCE_HF_CATALOG
  for (const p of presets) {
    if (matchedLocalPresetIds.has(p.id) || !p.radPath) continue
    const sizeGiB = p.sizeGiB ?? 8.0
    const radBase = basename(p.radPath, ".rad")
    const parsedFmt = radBase.toUpperCase().match(/IQ[0-9]R(?:-[A-Z0-9]+)?|EXL3|W[48]A[48]|BF16/)?.[0] || "RAD"
    const isQwen4Extra = /qwen4|qwen-4/i.test(radBase)
    const parsedParams = isQwen4Extra
      ? { totalB: 35, activeB: 3.1, isMoe: true, paramsLabel: "35B-A3B" }
      : estimateParamsFromName(p.friendlyName, sizeGiB, p.kv || "iq8r")
    const scored = computeDualFit(
      {
        sizeGiB,
        totalParamsB: parsedParams.totalB,
        activeParamsB: parsedParams.activeB,
        isMoe: parsedParams.isMoe,
        format: parsedFmt,
        drafter: /df/i.test(radBase) ? "DFlash2" : /mtp/i.test(radBase) ? "MTP" : "none",
        modelMaxCtx: p.ctx || 65536,
        targetCtx,
        compatible: true,
        measuredDecodeMid: parseBenchDecodeRangeMid(p.benchDecode),
        hasVision: p.id === "gemma4" || isQwen4Extra || /vl|vision|omni|e4b/i.test(p.friendlyName),
        supportsKvStreaming: isQwen4Extra || /qwen3\.8|glm-5|deepseek-v4/i.test(radBase),
        allowMmapPaged: true,
      },
      hw,
      tunedMode,
    )
    entries.push({
      id: `local-rad:${p.id}`,
      name: p.friendlyName,
      family: isQwen4Extra ? "Qwen 4" : "Local .rad",
      sourceKind: "local-rad",
      sourceLabel: p.experimental ? "⚠ Exp" : `✓ ${p.driveLabel || "Local"}`,
      paramsLabel: parsedParams.paramsLabel,
      totalParamsB: parsedParams.totalB,
      activeParamsB: parsedParams.activeB,
      isMoe: parsedParams.isMoe,
      format: parsedFmt,
      drafter: /df/i.test(radBase) ? "DFlash2" : /mtp/i.test(radBase) ? "MTP" : "none",
      category: parsedParams.isMoe ? "moe" : "general",
      installed: true,
      compatible: true,
      ...scored,
      targetCtx: Math.min(targetCtx, p.ctx || 65536),
      notes: `${p.experimental ? "Experimental local container — not production-validated" : p.inFleet ? p.tagline : "Discovered locally — not fleet-validated"}${p.inFleet ? "" : ` · ${p.tagline || p.radPath}`}`,
      presetId: p.id,
      radPath: p.radPath,
    })
  }

  // 3. Local convertible HF Safetensors & GGUF checkpoints scanned across drives
  for (const src of convertSources) {
    const rawGiB = Math.max(0.5, src.sizeBytes / 1024 ** 3)
    const compatible = src.compatible !== false
    const rec = recipesByName.get(src.suggestedRecipe)
    const targetFmt = estimateTargetFormatFromRecipe(src.suggestedRecipe, src.kind.toUpperCase())
    const inferred = estimateParamsFromName(src.name, rawGiB, src.kind)
    const estRadGiB =
      src.kind === "hf" && src.suggestedRecipe && src.suggestedRecipe !== "(pack-as-is)"
        ? Math.max(1.2, inferred.totalB * estimateBytesPerParam(targetFmt) * 1.05)
        : rawGiB

    const scored = computeDualFit(
      {
        sizeGiB: estRadGiB,
        totalParamsB: inferred.totalB,
        activeParamsB: inferred.activeB,
        isMoe: inferred.isMoe,
        format: targetFmt,
        drafter: targetFmt.includes("DF2") ? "DFlash2" : "none",
        modelMaxCtx: 65536,
        targetCtx,
        compatible,
        hasVision: /e4b|vl|vision/i.test(src.name),
      },
      hw,
      tunedMode,
    )

    entries.push({
      id: `convert:${src.id}`,
      name: `${src.name}`,
      family: src.modelType || src.kind.toUpperCase(),
      sourceKind: "local-convert",
      sourceLabel: compatible ? "Local Conv" : "Unsupported",
      paramsLabel: inferred.paramsLabel,
      totalParamsB: inferred.totalB,
      activeParamsB: inferred.activeB,
      isMoe: inferred.isMoe,
      format: `${src.kind.toUpperCase()}→${targetFmt}`,
      drafter: targetFmt.includes("DF2") ? "DFlash2" : "none",
      category: inferred.isMoe ? "moe" : /coder|code/i.test(src.name) ? "coding" : "general",
      installed: false,
      compatible,
      incompatibleReason: src.incompatibleReason,
      ...scored,
      targetCtx,
      notes: compatible ? src.compatNote : src.incompatibleReason || "Incompatible for rad-convert",
      convertSource: src,
      suggestedRecipe: src.suggestedRecipe || "(pack-as-is)",
      requiredSetFlags: rec?.requiredSetFlags,
      extraQuantFlags: src.extraQuantFlags,
    })
  }

  // 4. Live Hugging Face Search Hits
  for (const hit of hfHits) {
    if (seenRepos.has(hit.id.toLowerCase())) continue
    seenRepos.add(hit.id.toLowerCase())
    const fmt = hit.formatHint === "rad" || hit.isRadiance ? "RAD" : hit.formatHint === "gguf" ? "GGUF" : "HF"
    const inferred = estimateParamsFromName(hit.id, 10, fmt)
    const estGiB = Math.max(1.8, inferred.totalB * estimateBytesPerParam(hit.id))
    const compatible = fmt !== "GGUF" || /hy-memory|ling-3\.0/i.test(hit.id)
    const scored = computeDualFit(
      {
        sizeGiB: estGiB,
        totalParamsB: inferred.totalB,
        activeParamsB: inferred.activeB,
        isMoe: inferred.isMoe,
        format: fmt,
        drafter: /df2|dflash/i.test(hit.id) ? "DFlash2" : /mtp/i.test(hit.id) ? "MTP" : "none",
        modelMaxCtx: 65536,
        targetCtx,
        compatible,
        supportsKvStreaming: /flash-next|glm-5|deepseek-v4/i.test(hit.id),
      },
      hw,
      tunedMode,
    )
    entries.push({
      id: `hf-live:${hit.id}`,
      name: hit.id,
      family: "HF Live",
      sourceKind: "hf-live",
      sourceLabel: hit.isRadiance ? "HF .rad" : `HF ${fmt}`,
      paramsLabel: inferred.paramsLabel,
      totalParamsB: inferred.totalB,
      activeParamsB: inferred.activeB,
      isMoe: inferred.isMoe,
      format: fmt,
      drafter: /df2|dflash/i.test(hit.id) ? "DFlash2" : "none",
      category: inferred.isMoe ? "moe" : "general",
      installed: false,
      compatible,
      incompatibleReason: compatible ? undefined : "Raw GGUF repo — prefer HF BF16 or pre-built .rad",
      ...scored,
      targetCtx,
      notes: `HF Live (↓${hit.downloads.toLocaleString()} · ♥${hit.likes}) · Press Enter to inspect & pull`,
      repoId: hit.id,
    })
  }

  return entries
}

export function filterAndSortFitRows(
  entries: readonly UnifiedFitEntry[],
  opts: {
    fitFilter: FitFilterMode
    sortMode: FitSortMode
    categoryFilter: FitCategoryFilter
    showIncompatible: boolean
    query: string
  },
): UnifiedFitEntry[] {
  const q = opts.query.trim().toLowerCase()
  const filtered = entries.filter((e) => {
    if (!e.compatible && !opts.showIncompatible) return false
    if (opts.fitFilter === "perfect" && e.fitLevel !== "Perfect") return false
    if (opts.fitFilter === "good+" && e.fitLevel !== "Perfect" && e.fitLevel !== "Good") return false
    if (opts.fitFilter === "runnable" && (e.fitLevel === "Too Tight" || !e.compatible)) return false

    if (opts.categoryFilter === "rad-hf" && e.sourceKind !== "rad-hf" && e.sourceKind !== "hf-live") return false
    if (opts.categoryFilter === "local-convert" && e.sourceKind !== "local-convert") return false
    if (opts.categoryFilter === "installed" && !e.installed) return false
    if (opts.categoryFilter === "coding" && e.category !== "coding") return false
    if (opts.categoryFilter === "moe" && !e.isMoe && e.category !== "moe") return false
    if (opts.categoryFilter === "multimodal" && e.category !== "vision" && e.category !== "media") return false

    if (q) {
      const hay = `${e.id} ${e.presetId ?? ""} ${e.radPath ?? ""} ${e.name} ${e.family} ${e.format} ${e.repoId ?? ""} ${e.notes} ${e.sourceLabel}`.toLowerCase()
      const qNorm = q.replace(/[\s_-]+/g, "")
      return hay.includes(q) || hay.replace(/[\s_-]+/g, "").includes(qNorm)
    }
    return true
  })

  filtered.sort((a, b) => {
    switch (opts.sortMode) {
      case "tps":
        return b.estTps - a.estTps || b.score - a.score
      case "mem":
        return a.estMemGiB - b.estMemGiB || b.score - a.score
      case "params":
        return b.totalParamsB - a.totalParamsB || b.score - a.score
      case "name":
        return a.name.localeCompare(b.name)
      case "score":
      default:
        return b.score - a.score || b.estTps - a.estTps
    }
  })
  return filtered
}

export function buildRadConvertCommandPreview(
  entry: UnifiedFitEntry,
  opts?: { recipeName?: string; maxCtx?: number; outDir?: string; draftModel?: string },
): string {
  if (entry.sourceKind === "rad-hf" || entry.sourceKind === "hf-live") {
    return `empyrean-tui download ${entry.repoId}`
  }
  if (entry.sourceKind === "local-rad") {
    return entry.presetId ? `empyrean-tui start ${entry.presetId}` : `rad-info ${entry.radPath}`
  }
  if (!entry.compatible) {
    return `# Incompatible: ${entry.incompatibleReason || "Unsupported format for rad-convert"}`
  }
  const srcPath = entry.convertSource?.path ?? "<model-dir>"
  const cleanName = basename(srcPath).replace(/\.gguf$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-")
  const outPath = join(opts?.outDir || PATHS.defaultRadOutDir, `${cleanName}.rad`)
  const recName = opts?.recipeName || entry.suggestedRecipe || "(pack-as-is)"
  const maxCtx = opts?.maxCtx || entry.targetCtx || 65536

  const parts = ["rad-convert", srcPath, "-o", outPath, "--max-ctx", String(maxCtx)]
  if (recName && recName !== "(pack-as-is)") {
    parts.push("--recipe", `data/recipes/${recName}`)
  }
  for (const s of entry.requiredSetFlags ?? []) {
    parts.push("--set", s)
  }
  for (const qf of entry.extraQuantFlags ?? []) {
    parts.push("--quant", `'${qf}'`)
  }
  if (opts?.draftModel) {
    parts.push("--draft-model", opts.draftModel)
  }
  return parts.join(" ")
}
