use std::collections::{BTreeSet, HashSet};
use std::env;
use std::fs::{self, File};
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RadFileItem {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
    pub drive_label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecipeMeta {
    pub name: String,
    pub path: String,
    pub summary: String,
    pub requires_calib: bool,
    pub requires_imatrix: bool,
    pub required_set_flags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConvertSourceItem {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub path: String,
    pub size_bytes: u64,
    pub model_type: String,
    pub suggested_recipe: String,
    pub compat_note: String,
    pub compatible: bool,
    pub incompatible_reason: Option<String>,
    pub extra_quant_flags: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanResult {
    pub roots: Vec<String>,
    pub rad_files: Vec<RadFileItem>,
    pub recipes: Vec<RecipeMeta>,
    pub convert_sources: Vec<ConvertSourceItem>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GgufMeta {
    pub arch: String,
    pub file_type: i64,
}

const SUPPORTED_HF_ARCHS: &[&str] = &[
    "gemma4",
    "gemma3",
    "qwen35",
    "qwen35moe",
    "qwen4moe",
    "qwen4exp",
    "qwen3vl",
    "lfm3",
    "lfm2",
    "spark25",
    "museglimmer",
    "glm5next",
    "deepseek41",
    "ernie55",
    "gptoss",
    "bailinghybrid",
    "nemotronh",
    "flint",
    "inkling2",
    "llama",
    "minicpm",
    "hyv3",
    "hyv4flash",
    "raon1mini",
    "qwen3",
    "modernbert",
    "nomicbert",
    "unlimitedocr",
    "qwen3asr",
];

pub fn describe_drive_label(path: &Path) -> String {
    let s = path.to_string_lossy();
    if let Some(rest) = s.strip_prefix("/mnt/") {
        let seg = rest.split('/').next().unwrap_or("mnt");
        if seg.len() > 18 {
            return format!("{}...", &seg[..15]);
        }
        return seg.to_string();
    }
    if let Some(rest) = s.strip_prefix("/media/") {
        let mut parts = rest.split('/');
        let _user = parts.next();
        if let Some(vol) = parts.next() {
            return vol.to_string();
        }
    }
    "local".to_string()
}

pub fn discover_model_roots(extra: &[PathBuf]) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |p: PathBuf| {
        if p.exists() && seen.insert(p.clone()) {
            roots.push(p);
        }
    };

    if let Ok(dirs) = env::var("RADIANCE_MODEL_DIRS") {
        for part in dirs.split(':').map(str::trim).filter(|s| !s.is_empty()) {
            add(PathBuf::from(part));
        }
    }
    if let Ok(rdir) = env::var("RADIANCE_RAD_DIR") {
        let trimmed = rdir.trim();
        if !trimmed.is_empty() {
            if let Some(parent) = Path::new(trimmed).parent() {
                add(parent.to_path_buf());
            }
        }
    }

    if let Ok(entries) = fs::read_dir("/mnt") {
        for ent in entries.flatten() {
            add(ent.path());
        }
    }

    let user = env::var("USER").unwrap_or_default();
    if !user.is_empty() {
        let media = PathBuf::from("/media").join(user);
        if let Ok(entries) = fs::read_dir(&media) {
            for ent in entries.flatten() {
                let vol = ent.path();
                let ark_llm = vol.join("ark").join("llm");
                if ark_llm.exists() {
                    add(ark_llm);
                } else {
                    add(vol);
                }
            }
        }
    }

    if let Ok(home) = env::var("HOME") {
        add(PathBuf::from(home).join("models"));
    }
    for e in extra {
        add(e.clone());
    }
    roots
}

fn read_u32_le(buf: &[u8], off: usize) -> Option<u32> {
    let slice = buf.get(off..off + 4)?;
    Some(u32::from_le_bytes(slice.try_into().ok()?))
}

fn read_u64_le(buf: &[u8], off: usize) -> Option<u64> {
    let slice = buf.get(off..off + 8)?;
    Some(u64::from_le_bytes(slice.try_into().ok()?))
}

fn skip_gguf_val(buf: &[u8], off: usize, vtype: u32, depth: u8) -> Option<usize> {
    if depth > 4 || off > buf.len() {
        return None;
    }
    match vtype {
        0 | 1 | 7 => (off + 1 <= buf.len()).then_some(off + 1),
        2 | 3 => (off + 2 <= buf.len()).then_some(off + 2),
        4..=6 => (off + 4 <= buf.len()).then_some(off + 4),
        10..=12 => (off + 8 <= buf.len()).then_some(off + 8),
        8 => {
            let slen = read_u64_le(buf, off)? as usize;
            let end = off.checked_add(8)?.checked_add(slen)?;
            (end <= buf.len()).then_some(end)
        }
        9 => {
            let elem_t = read_u32_le(buf, off)?;
            let count = read_u64_le(buf, off + 4)? as usize;
            if count > 100_000 {
                return None;
            }
            let mut pos = off + 12;
            for _ in 0..count {
                pos = skip_gguf_val(buf, pos, elem_t, depth + 1)?;
            }
            Some(pos)
        }
        _ => None,
    }
}

pub fn parse_gguf_header_bytes(buf: &[u8]) -> Option<GgufMeta> {
    if buf.len() < 24 || &buf[..4] != b"GGUF" {
        return None;
    }
    let version = read_u32_le(buf, 4)?;
    if !(2..=10).contains(&version) {
        return None;
    }
    let kv_count = read_u64_le(buf, 16)?.min(256);
    let mut pos = 24usize;
    let mut arch = String::new();
    let mut file_type = -1i64;

    for _ in 0..kv_count {
        let key_len = read_u64_le(buf, pos)? as usize;
        pos += 8;
        let key_bytes = buf.get(pos..pos.checked_add(key_len)?)?;
        let key = String::from_utf8_lossy(key_bytes).to_string();
        pos += key_len;
        let vtype = read_u32_le(buf, pos)?;
        pos += 4;

        if key == "general.architecture" && vtype == 8 {
            if let Some(slen) = read_u64_le(buf, pos).map(|x| x as usize) {
                if let Some(sb) = buf.get(pos + 8..pos + 8 + slen) {
                    arch = String::from_utf8_lossy(sb).to_string();
                }
            }
        } else if key == "general.file_type" && (vtype == 4 || vtype == 5) {
            if let Some(ft) = read_u32_le(buf, pos) {
                file_type = i64::from(ft);
            }
        }

        if !arch.is_empty() && file_type >= 0 {
            break;
        }
        pos = match skip_gguf_val(buf, pos, vtype, 0) {
            Some(next) => next,
            None => break,
        };
    }

    if arch.is_empty() && file_type < 0 {
        None
    } else {
        Some(GgufMeta { arch, file_type })
    }
}

pub fn read_gguf_header_meta(path: &Path) -> Option<GgufMeta> {
    let mut f = File::open(path).ok()?;
    let mut buf = vec![0u8; 65536];
    let n = f.read(&mut buf).ok()?;
    parse_gguf_header_bytes(&buf[..n])
}

pub fn parse_recipe_text(name: &str, path: &Path, raw: &str) -> RecipeMeta {
    let mut summary = name.to_string();
    let mut flags = BTreeSet::new();

    for line in raw.lines() {
        let t = line.trim();
        if t.starts_with('#') && t.len() > 2 && summary == name {
            summary = t.trim_start_matches('#').trim().chars().take(72).collect();
        }
        if t.starts_with('#') {
            let mut rest = t;
            while let Some(idx) = rest.find("--set ") {
                let after = rest[idx + 6..].trim_start();
                let token = after
                    .split(|c: char| c.is_whitespace() || c == '\\')
                    .next()
                    .unwrap_or("");
                if token.contains('=') && !token.contains('<') {
                    flags.insert(token.to_string());
                }
                rest = after;
            }
        }
    }

    let requires_calib = raw.contains("$CALIB") || raw.contains("${CALIB}") || raw.contains("calib=");
    let requires_imatrix =
        raw.contains("--imatrix") || raw.contains("iq1_s") || raw.contains("iq2_xxs");

    RecipeMeta {
        name: name.to_string(),
        path: path.to_string_lossy().to_string(),
        summary,
        requires_calib,
        requires_imatrix,
        required_set_flags: flags.into_iter().collect(),
    }
}

pub fn discover_recipes(recipes_dir: &Path) -> Vec<RecipeMeta> {
    let mut out = vec![RecipeMeta {
        name: "(pack-as-is)".to_string(),
        path: String::new(),
        summary: "No recipe (keep BF16/source weights as stored)".to_string(),
        requires_calib: false,
        requires_imatrix: false,
        required_set_flags: Vec::new(),
    }];
    let Ok(entries) = fs::read_dir(recipes_dir) else {
        return out;
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("recipe"))
        .collect();
    files.sort();
    for p in files {
        let name = p
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        if let Ok(raw) = fs::read_to_string(&p) {
            out.push(parse_recipe_text(&name, &p, &raw));
        }
    }
    out
}

fn recipe_usable_now(r: &RecipeMeta) -> bool {
    let has_calib = env::var("CALIB")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);
    !(r.requires_calib && !has_calib) && !r.requires_imatrix
}

fn suggest_recipe(name: &str, kind: &str, recipes: &[RecipeMeta]) -> (String, String) {
    let low = name.to_ascii_lowercase();
    let find_rec = |needle: &str| -> String {
        recipes
            .iter()
            .find(|r| recipe_usable_now(r) && r.name.to_ascii_lowercase().contains(needle))
            .map(|r| r.name.clone())
            .unwrap_or_default()
    };

    if kind == "gguf" {
        if low.contains("hy-memory") || low.contains("hy_memory") {
            let rec = find_rec("hy-memory-30b-a3b-gguf-q4k-to-w4.recipe");
            return (
                if rec.is_empty() { "(pack-as-is)".into() } else { rec },
                "GGUF Hy-Memory matches hy-memory Q4K-to-W4 recipe.".into(),
            );
        }
        if low.contains("ling-3.0-tiny") || low.contains("ling3") {
            let rec = find_rec("ling-3.0-tiny-bf16-gguf.recipe");
            return (
                if rec.is_empty() { "(pack-as-is)".into() } else { rec },
                "GGUF Ling-3.0 matches ling-3.0-tiny recipe.".into(),
            );
        }
        return (
            "(pack-as-is)".into(),
            "GGUF repack requires supported architecture; preflight checks exact weights.".into(),
        );
    }

    if low.contains("gemma-4-e4b") || low.contains("gemma4-e4b") {
        let rec = find_rec("gemma4-e4b-bf16-w4a8.recipe");
        return (
            if rec.is_empty() { "(pack-as-is)".into() } else { rec },
            "HF BF16 Gemma-4 E4B matches stock gemma4-e4b W4A8 recipe.".into(),
        );
    }
    if low.contains("spark-x2.6") || low.contains("spark2") {
        let rec = find_rec("spark-x26-4b-iq8r.recipe");
        let chosen = if rec.is_empty() {
            "(pack-as-is)".to_string()
        } else {
            rec
        };
        let note = if chosen == "(pack-as-is)" {
            "HF Spark X2.6 packs cleanly as BF16 (.rad) without calibration data ($CALIB)."
        } else {
            "HF Spark X2.6 matches spark-x26-4b-iq8r.recipe."
        };
        return (chosen, note.into());
    }
    if low.contains("lfm3") || low.contains("lfm-3") {
        let rec = find_rec("lfm3-1.7b-iq8r.recipe");
        return (
            if rec.is_empty() { "(pack-as-is)".into() } else { rec },
            "HF LFM3 converts cleanly to .rad.".into(),
        );
    }
    if low.contains("qwen4") {
        let rec = find_rec("qwen4-35b-a3b-iq6r-df2.recipe");
        return (
            if rec.is_empty() { "(pack-as-is)".into() } else { rec },
            "HF Qwen4-35B-A3B matches IQR / DFlash2 recipes.".into(),
        );
    }
    if low.contains("qwen3.8") || low.contains("qwen35") {
        let rec = find_rec("q38-27b");
        return (
            if rec.is_empty() { "(pack-as-is)".into() } else { rec },
            "HF Qwen3.5/3.8 matches IQ8R / IQR-V4 recipes.".into(),
        );
    }
    (
        "(pack-as-is)".into(),
        "HF Safetensors directory: choose a matching recipe or pack BF16 as-is.".into(),
    )
}

fn is_secondary_or_aux_gguf(low: &str, size_bytes: u64) -> bool {
    if low.starts_with("mmproj") || low.starts_with("mtp-") {
        return true;
    }
    if low.contains("-lora") || low.contains("_lora") || low.contains(".lora") {
        return true;
    }
    if low.contains("dspark") || low.contains("fastmtp") || low.contains("-head") {
        return true;
    }
    if low.ends_with("-mtp.gguf") && size_bytes < 2 * 1024 * 1024 * 1024 {
        return true;
    }
    // Check secondary shards: -00002-of-00005.gguf ... -00009-of-...
    if let Some(pos) = low.find("-of-") {
        if pos >= 6 && low[..pos].ends_with(|c: char| c.is_ascii_digit()) {
            let shard_num_str = &low[pos - 5..pos];
            if shard_num_str.chars().all(|c| c.is_ascii_digit()) && shard_num_str != "00001" {
                return true;
            }
        }
    }
    false
}

pub fn scan_workspace(recipes_dir: &Path, extra_roots: &[PathBuf]) -> ScanResult {
    let roots = discover_model_roots(extra_roots);
    let recipes = discover_recipes(recipes_dir);

    let mut rad_files = Vec::new();
    let mut convert_sources = Vec::new();
    let mut seen_paths = HashSet::new();
    let mut seen_inodes = HashSet::new();
    let mut seen_content = HashSet::new();

    let skip_dirs: HashSet<&str> = [
        "node_modules",
        ".git",
        ".cache",
        "build",
        "dist",
        "target",
        "lost+found",
        "__pycache__",
        "$RECYCLE.BIN",
        "System Volume Information",
    ]
    .into_iter()
    .collect();

    fn walk(
        dir: &Path,
        depth: usize,
        recipes: &[RecipeMeta],
        skip_dirs: &HashSet<&str>,
        seen_paths: &mut HashSet<PathBuf>,
        seen_inodes: &mut HashSet<(u64, u64)>,
        seen_content: &mut HashSet<String>,
        rad_files: &mut Vec<RadFileItem>,
        convert_sources: &mut Vec<ConvertSourceItem>,
    ) {
        if depth > 3 {
            return;
        }
        let Ok(rd) = fs::read_dir(dir) else {
            return;
        };
        let mut names = Vec::new();
        let mut child_dirs = Vec::new();
        let mut files = Vec::new();
        for ent in rd.flatten() {
            let fname = ent.file_name().to_string_lossy().to_string();
            if fname.starts_with('.') || skip_dirs.contains(fname.as_str()) {
                continue;
            }
            let p = ent.path();
            if let Ok(md) = fs::metadata(&p) {
                if md.is_dir() {
                    child_dirs.push((fname.clone(), p));
                } else if md.is_file() {
                    files.push((fname.clone(), p, md));
                }
                names.push(fname);
            }
        }

        // Check HF Safetensors checkpoint directory
        let has_config = names.iter().any(|n| n == "config.json");
        let has_st = names
            .iter()
            .any(|n| n.ends_with(".safetensors") || n == "model.safetensors.index.json");
        if has_config && has_st {
            let canonical = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
            if seen_paths.insert(canonical) {
                let mut model_type = "hf".to_string();
                let mut dtype = String::new();
                let mut quant_method = String::new();
                if let Ok(raw_cfg) = fs::read_to_string(dir.join("config.json")) {
                    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw_cfg) {
                        if let Some(mt) = v.get("model_type").and_then(|s| s.as_str()) {
                            model_type = mt.to_string();
                        }
                        if let Some(dt) = v
                            .get("torch_dtype")
                            .or_else(|| v.get("dtype"))
                            .and_then(|s| s.as_str())
                        {
                            dtype = dt.to_ascii_lowercase();
                        }
                        if let Some(qm) = v
                            .get("quantization_config")
                            .and_then(|q| q.get("quant_method"))
                            .and_then(|s| s.as_str())
                        {
                            quant_method = qm.to_ascii_lowercase();
                        }
                    }
                }
                let size_bytes: u64 = files
                    .iter()
                    .filter(|(n, _, _)| n.ends_with(".safetensors"))
                    .map(|(_, _, md)| md.len())
                    .sum();
                let name = dir
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("hf-model")
                    .to_string();
                let ckey = format!("hf|{name}|{size_bytes}");
                if seen_content.insert(ckey) {
                    let arch_id: String = model_type
                        .to_ascii_lowercase()
                        .chars()
                        .filter(|c| c.is_ascii_alphanumeric())
                        .collect();
                    let (suggested_recipe, mut compat_note) = suggest_recipe(&name, "hf", recipes);
                    let mut compatible = true;
                    let mut incompatible_reason = None;
                    let mut extra_quant_flags = Vec::new();

                    if quant_method == "bitsandbytes" {
                        compatible = false;
                        incompatible_reason = Some(
                            "BitsAndBytes 4-bit HF quant is not supported by Radiance (use unquantised BF16 HF weights or a pre-built .rad)."
                                .into(),
                        );
                    } else if !SUPPORTED_HF_ARCHS.contains(&arch_id.as_str()) {
                        compatible = false;
                        incompatible_reason = Some(format!(
                            "Architecture '{model_type}' has no Radiance plugin yet."
                        ));
                    } else if arch_id == "lfm3" && dtype == "float16" {
                        if suggested_recipe == "(pack-as-is)" {
                            extra_quant_flags.push("*.weight=cast:dtype=bf16".into());
                        } else {
                            extra_quant_flags = vec![
                                "*.conv.weight=cast:dtype=bf16".into(),
                                "*.attn_gate.weight=cast:dtype=bf16".into(),
                                "*_norm.weight=cast:dtype=bf16".into(),
                                "token_embd.weight=cast:dtype=bf16".into(),
                            ];
                        }
                        compat_note =
                            "HF F16 LFM3 — auto-casts F16 non-quant weights to BF16 for Radiance."
                                .into();
                    }

                    if let Some(ref reason) = incompatible_reason {
                        compat_note = reason.clone();
                    }

                    convert_sources.push(ConvertSourceItem {
                        id: dir.to_string_lossy().to_string(),
                        name,
                        kind: "hf".into(),
                        path: dir.to_string_lossy().to_string(),
                        size_bytes,
                        model_type,
                        suggested_recipe,
                        compat_note,
                        compatible,
                        incompatible_reason,
                        extra_quant_flags,
                    });
                }
            }
            return;
        }

        for (fname, fpath, md) in files {
            let low = fname.to_ascii_lowercase();
            let canonical = fs::canonicalize(&fpath).unwrap_or_else(|_| fpath.clone());
            let inode = (md.dev(), md.ino());

            if low.ends_with(".rad") {
                if seen_paths.insert(canonical) && seen_inodes.insert(inode) {
                    let ckey = format!("rad|{fname}|{}", md.len());
                    if seen_content.insert(ckey) {
                        rad_files.push(RadFileItem {
                            path: fpath.to_string_lossy().to_string(),
                            name: fname.trim_end_matches(".rad").to_string(),
                            size_bytes: md.len(),
                            drive_label: describe_drive_label(&fpath),
                        });
                    }
                }
            } else if low.ends_with(".gguf") {
                if is_secondary_or_aux_gguf(&low, md.len()) {
                    continue;
                }
                let ckey = format!("gguf|{fname}|{}", md.len());
                if !seen_paths.insert(canonical)
                    || !seen_inodes.insert(inode)
                    || !seen_content.insert(ckey)
                {
                    continue;
                }

                let hdr = read_gguf_header_meta(&fpath);
                let arch = hdr
                    .as_ref()
                    .map(|h| h.arch.clone())
                    .unwrap_or_else(|| "gguf".into());
                let ftype = hdr.as_ref().map(|h| h.file_type).unwrap_or(-1);
                let (suggested_recipe, rec_note) = suggest_recipe(&fname, "gguf", recipes);
                let supported_gguf = arch == "bailinghybrid"
                    || arch == "hyv3"
                    || (arch == "qwen4exp" && ftype == 15);
                let incompatible_reason = if supported_gguf {
                    None
                } else if hdr.is_some() {
                    let ft_str = if ftype >= 0 {
                        format!(" (ftype {ftype})")
                    } else {
                        String::new()
                    };
                    Some(format!(
                        "Radiance cannot convert {arch} GGUF{ft_str} — use HF BF16 weights or a pre-built .rad, or run this GGUF in rxinfer/llama.cpp."
                    ))
                } else {
                    Some("Unreadable or truncated GGUF header (missing general.architecture).".into())
                };
                let compat_note = incompatible_reason.clone().unwrap_or(rec_note);

                convert_sources.push(ConvertSourceItem {
                    id: fpath.to_string_lossy().to_string(),
                    name: fname,
                    kind: "gguf".into(),
                    path: fpath.to_string_lossy().to_string(),
                    size_bytes: md.len(),
                    model_type: arch,
                    suggested_recipe,
                    compat_note,
                    compatible: supported_gguf,
                    incompatible_reason,
                    extra_quant_flags: Vec::new(),
                });
            }
        }

        for (_dname, dpath) in child_dirs {
            walk(
                &dpath,
                depth + 1,
                recipes,
                skip_dirs,
                seen_paths,
                seen_inodes,
                seen_content,
                rad_files,
                convert_sources,
            );
        }
    }

    for r in &roots {
        walk(
            r,
            0,
            &recipes,
            &skip_dirs,
            &mut seen_paths,
            &mut seen_inodes,
            &mut seen_content,
            &mut rad_files,
            &mut convert_sources,
        );
    }

    rad_files.sort_by(|a, b| a.name.cmp(&b.name));
    convert_sources.sort_by(|a, b| {
        b.compatible
            .cmp(&a.compatible)
            .then_with(|| a.kind.cmp(&b.kind).reverse())
            .then_with(|| a.name.cmp(&b.name))
    });

    ScanResult {
        roots: roots.into_iter().map(|p| p.to_string_lossy().to_string()).collect(),
        rad_files,
        recipes,
        convert_sources,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_synthetic_gguf_v3_header() {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"GGUF");
        buf.extend_from_slice(&3u32.to_le_bytes());
        buf.extend_from_slice(&0u64.to_le_bytes()); // tensor_count
        buf.extend_from_slice(&2u64.to_le_bytes()); // kv_count

        // KV 1: general.architecture = "qwen35" (string = 8)
        let k1 = b"general.architecture";
        buf.extend_from_slice(&(k1.len() as u64).to_le_bytes());
        buf.extend_from_slice(k1);
        buf.extend_from_slice(&8u32.to_le_bytes());
        let v1 = b"qwen35";
        buf.extend_from_slice(&(v1.len() as u64).to_le_bytes());
        buf.extend_from_slice(v1);

        // KV 2: general.file_type = 15 (u32 = 4)
        let k2 = b"general.file_type";
        buf.extend_from_slice(&(k2.len() as u64).to_le_bytes());
        buf.extend_from_slice(k2);
        buf.extend_from_slice(&4u32.to_le_bytes());
        buf.extend_from_slice(&15u32.to_le_bytes());

        let meta = parse_gguf_header_bytes(&buf).expect("valid gguf meta");
        assert_eq!(
            meta,
            GgufMeta {
                arch: "qwen35".into(),
                file_type: 15
            }
        );
    }

    #[test]
    fn parses_recipe_calib_and_set_flags() {
        let gemma = parse_recipe_text(
            "gemma4-e4b-bf16-w4a8.recipe",
            Path::new("/tmp/gemma4.recipe"),
            "# Gemma 4 W4A8\n# --set quantization_config.quant_method=compressed-tensors -o out.rad\nblk.*.attn_qkv.weight rtn codes=i8\n",
        );
        assert!(!gemma.requires_calib);
        assert_eq!(
            gemma.required_set_flags,
            vec!["quantization_config.quant_method=compressed-tensors"]
        );

        let spark = parse_recipe_text(
            "spark-x26-4b-iq8r.recipe",
            Path::new("/tmp/spark.recipe"),
            "# Spark\nblk.*.attn_q.weight gptq codes=i8 calib=$CALIB\n",
        );
        assert!(spark.requires_calib);
    }
}
