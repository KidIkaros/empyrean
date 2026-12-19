use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct RadianceProbe {
    pub server_running: bool,
    pub server_pid: Option<u32>,
    pub server_host: String,
    pub server_port: u16,
    pub server_target: String,
    pub health_ok: bool,
    pub auth_required: bool,
    pub api_ready: bool,
    pub loaded_model_id: String,
    pub loaded_max_ctx: u64,
    pub load_seconds: Option<f64>,
    /// raw /v1/models entries — the endpoint-driven discovery surface. Additive wire
    /// contract: older consumers ignore it, newer ones merge canonical entries the
    /// local catalog has never seen into the operator surface.
    #[serde(default)]
    pub api_models: Vec<serde_json::Value>,
    pub fleet: Option<serde_json::Value>,
    pub memory: Option<serde_json::Value>,
    pub stats: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreflightResult {
    pub ok: bool,
    pub estimated_size: String,
    pub summary: String,
    pub error: String,
}

fn is_pid_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    Path::new(&format!("/proc/{pid}")).exists()
}

fn parse_meta_file() -> (String, u16, String) {
    let mut host = "127.0.0.1".to_string();
    let mut port = 8098u16;
    let mut target = String::new();
    let Ok(raw) = fs::read_to_string("/tmp/rx9060xt-radiance.meta") else {
        return (host, port, target);
    };
    for line in raw.lines() {
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let clean = v.trim().trim_matches('\'').trim_matches('"');
        match k.trim() {
            "host" if !clean.is_empty() => host = clean.to_string(),
            "port" => {
                if let Ok(p) = clean.parse::<u16>() {
                    if p > 0 {
                        port = p;
                    }
                }
            }
            "target" if !clean.is_empty() => target = clean.to_string(),
            _ => {}
        }
    }
    (host, port, target)
}

pub fn local_probe_host(server_host: &str) -> &str {
    if server_host.is_empty() || server_host == "0.0.0.0" || server_host == "::" {
        "127.0.0.1"
    } else {
        server_host
    }
}

pub fn telemetry_auth_backoff_ms(consecutive_failures: u32) -> u64 {
    match consecutive_failures {
        0 | 1 => 5_000,
        2 => 15_000,
        3 => 30_000,
        _ => 60_000,
    }
}

fn read_env_file_value(path: &Path, key: &str) -> Option<String> {
    let raw = fs::read_to_string(path).ok()?;
    for raw_line in raw.lines() {
        let mut line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("export ") {
            line = rest.trim_start();
        }
        let Some((name, value)) = line.split_once('=') else {
            continue;
        };
        if name.trim() != key {
            continue;
        }
        let mut value = value.trim().to_string();
        if value.len() >= 2 {
            let bytes = value.as_bytes();
            let first = bytes[0];
            let last = bytes[bytes.len() - 1];
            if (first == b'"' && last == b'"') || (first == b'\'' && last == b'\'') {
                value.remove(0);
                value.pop();
            }
        }
        let value = value.trim().to_string();
        if !value.is_empty() {
            return Some(value);
        }
    }
    None
}

fn home_config_file(parts: &[&str]) -> Option<PathBuf> {
    let mut path = PathBuf::from(env::var_os("HOME")?);
    for part in parts {
        path.push(part);
    }
    Some(path)
}

pub fn resolve_api_key(cli_key: Option<&str>) -> Option<String> {
    if let Some(key) = cli_key.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(key.to_string());
    }
    // the rebrand dual-read, same rule as the engine's rad_env shim:
    // EMPYREAN_ wins where set, RADIANCE_ keeps working
    if let Some(key) = env::var("EMPYREAN_API_KEY")
        .ok()
        .or_else(|| env::var("RADIANCE_API_KEY").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        return Some(key);
    }
    let mut candidates = Vec::new();
    if let Some(path) = home_config_file(&[".config", "empyrean", "fleet.env"]) {
        candidates.push(path);
    }
    if let Some(path) = home_config_file(&[".config", "radiance", "fleet.env"]) {
        candidates.push(path);
    }
    if let Some(path) = home_config_file(&[".config", "empyrean", "env"]) {
        candidates.push(path);
    }
    candidates
        .iter()
        .find_map(|path| {
            read_env_file_value(path, "EMPYREAN_API_KEY")
                .or_else(|| read_env_file_value(path, "RADIANCE_API_KEY"))
        })
}

pub async fn probe_radiance(
    fallback_port: u16,
    api_key: Option<&str>,
    probe_health: bool,
    probe_api: bool,
) -> RadianceProbe {
    let mut server_pid = None;
    let mut server_running = false;
    if let Ok(raw_pid) = fs::read_to_string("/tmp/rx9060xt-radiance.pid") {
        if let Ok(pid) = raw_pid.trim().parse::<i32>() {
            if is_pid_alive(pid) {
                server_pid = Some(pid as u32);
                server_running = true;
            }
        }
    }

    let (meta_host, meta_port, meta_target) = parse_meta_file();
    let server_host = if server_running {
        meta_host
    } else {
        "127.0.0.1".to_string()
    };
    let server_port = if server_running {
        meta_port
    } else {
        fallback_port
    };
    let server_target = if server_running {
        meta_target
    } else {
        String::new()
    };

    let probe_host = local_probe_host(&server_host).to_string();
    let base = format!("http://{probe_host}:{server_port}");
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(800))
        .build()
        .unwrap_or_default();

    let key = resolve_api_key(api_key);

    let mut health_ok = false;
    if probe_health {
        if let Ok(resp) = client.get(format!("{base}/health")).send().await {
            health_ok = resp.status().is_success();
        }
    }

    let mut auth_required = false;
    let mut models_endpoint_ok = false;
    let mut api_ready = false;
    let mut loaded_model_id = String::new();
    let mut loaded_max_ctx = 0u64;
    let mut load_seconds = None;
    let mut models_data: Vec<serde_json::Value> = Vec::new();

    if probe_api {
        let mut req = client.get(format!("{base}/v1/models"));
        if let Some(ref k) = key {
            req = req.bearer_auth(k);
        }
        if let Ok(resp) = req.send().await {
            if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
                auth_required = true;
            } else if resp.status().is_success() {
                models_endpoint_ok = true;
                if let Ok(v) = resp.json::<serde_json::Value>().await {
                    if let Some(arr) = v.get("data").and_then(|d| d.as_array()) {
                        models_data = arr.clone();
                        if let Some(first) = arr.first() {
                            if let Some(id) = first.get("id").and_then(|s| s.as_str()) {
                                api_ready = true;
                                loaded_model_id = id.to_string();
                                loaded_max_ctx = first
                                    .get("max_model_len")
                                    .and_then(|n| n.as_u64())
                                    .unwrap_or(0);
                                load_seconds = first.get("load_seconds").and_then(|n| n.as_f64());
                            }
                        }
                    }
                }
            }
        }
    }

    let mut fleet: Option<serde_json::Value> = None;
    let mut stats: Option<serde_json::Value> = None;
    let mut memory: Option<serde_json::Value> = None;

    if probe_api && models_endpoint_ok {
        let mut freq = client.get(format!("{base}/admin/fleet"));
        if let Some(ref k) = key {
            freq = freq.bearer_auth(k);
        }
        if let Ok(resp) = freq.send().await {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<serde_json::Value>().await {
                    if v.get("models").and_then(|m| m.as_array()).is_some() {
                        fleet = Some(v);
                    }
                }
            }
        }

        // /admin/memory answers from the engine's own 15 s cache of the sidecar's status,
        // so this probe is essentially free at any watcher cadence.
        let mut mreq = client.get(format!("{base}/admin/memory"));
        if let Some(ref k) = key {
            mreq = mreq.bearer_auth(k);
        }
        if let Ok(resp) = mreq.send().await {
            if resp.status().is_success() {
                if let Ok(v) = resp.json::<serde_json::Value>().await {
                    memory = Some(v);
                }
            }
        }

        let open_fleet_id = fleet
            .as_ref()
            .and_then(|f| f.get("models"))
            .and_then(|m| m.as_array())
            .and_then(|arr| {
                arr.iter().find(|item| {
                    let is_adapter = item
                        .get("adapter")
                        .and_then(|b| b.as_bool())
                        .unwrap_or(false);
                    let st = item
                        .get("state")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    !is_adapter && (st == "resident" || st == "open")
                })
            })
            .and_then(|m| m.get("id"))
            .and_then(|s| s.as_str())
            .map(str::to_string);

        if fleet.is_some() {
            loaded_model_id = open_fleet_id.clone().unwrap_or_default();
            if let Some(ref open_id) = open_fleet_id {
                // In fleet mode /v1/models lists every configured model (cold ones included),
                // so data[0] is arbitrary. Resolve the resident model's own entry — matching
                // either its canonical id or an alias entry pointing at it via `parent`.
                let entry = models_data
                    .iter()
                    .find(|m| m.get("id").and_then(|s| s.as_str()) == Some(open_id.as_str()))
                    .or_else(|| {
                        models_data.iter().find(|m| {
                            m.get("parent").and_then(|s| s.as_str()) == Some(open_id.as_str())
                        })
                    });
                if let Some(m) = entry {
                    loaded_max_ctx = m
                        .get("max_model_len")
                        .and_then(|n| n.as_u64())
                        .unwrap_or(loaded_max_ctx);
                }
            }
        }

        if fleet.is_none() || open_fleet_id.is_some() {
            let stats_url = if let Some(ref mid) = open_fleet_id {
                format!("{base}/stats?model={}", mid)
            } else {
                format!("{base}/stats")
            };
            let mut sreq = client.get(stats_url);
            if let Some(ref k) = key {
                sreq = sreq.bearer_auth(k);
            }
            if let Ok(resp) = sreq.send().await {
                if resp.status().is_success() {
                    if let Ok(v) = resp.json::<serde_json::Value>().await {
                        stats = Some(v);
                    }
                }
            }
        }
    }

    RadianceProbe {
        server_running,
        server_pid,
        server_host,
        server_port,
        server_target,
        health_ok,
        auth_required,
        api_ready,
        loaded_model_id,
        loaded_max_ctx,
        load_seconds,
        api_models: models_data,
        fleet,
        memory,
        stats,
    }
}

pub fn run_preflight(
    rad_convert_bin: &Path,
    radiance_home: &Path,
    source: &str,
    recipe: Option<&str>,
    max_ctx: u64,
    set_flags: &[String],
    quant_flags: &[String],
) -> PreflightResult {
    let mut cmd = Command::new(rad_convert_bin);
    cmd.env("RADIANCE_HOME", radiance_home)
        .arg(source)
        .arg("-o")
        .arg("/tmp/radcore-preflight.rad")
        .arg("--max-ctx")
        .arg(max_ctx.to_string())
        .arg("--plan-only");
    if let Some(rec) = recipe.filter(|r| !r.is_empty()) {
        cmd.arg("--recipe").arg(rec);
    }
    for s in set_flags {
        if !s.trim().is_empty() {
            cmd.arg("--set").arg(s.trim());
        }
    }
    for q in quant_flags {
        if !q.trim().is_empty() {
            cmd.arg("--quant").arg(q.trim());
        }
    }

    let Ok(out) = cmd.output() else {
        return PreflightResult {
            ok: false,
            estimated_size: String::new(),
            summary: String::new(),
            error: format!("failed to invoke {}", rad_convert_bin.display()),
        };
    };
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if out.status.success() {
        let estimated_size = combined
            .lines()
            .find_map(|l| {
                let idx = l.find("--plan-only: about ")?;
                let rest = &l[idx + "--plan-only: about ".len()..];
                rest.split(" would be written")
                    .next()
                    .map(|s| s.trim().to_string())
            })
            .unwrap_or_default();
        let plan_line = combined
            .lines()
            .find(|l| l.contains("I plan") && l.contains("weight"))
            .map(|l| l.trim().trim_start_matches("I plan").trim().to_string())
            .unwrap_or_default();
        let summary = match (estimated_size.is_empty(), plan_line.is_empty()) {
            (false, false) => format!("~{estimated_size} · {plan_line}"),
            (false, true) => format!("~{estimated_size}"),
            (true, false) => plan_line,
            (true, true) => "plan ok".to_string(),
        };
        PreflightResult {
            ok: true,
            estimated_size,
            summary,
            error: String::new(),
        }
    } else {
        let err_line = combined
            .lines()
            .map(str::trim)
            .filter(|l| {
                l.starts_with("E ")
                    || l.contains("error")
                    || l.contains("refused")
                    || l.contains("cannot")
                    || l.contains("does not serve")
            })
            .last()
            .or_else(|| {
                combined
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.is_empty())
                    .last()
            })
            .unwrap_or("rad-convert --plan-only failed");
        PreflightResult {
            ok: false,
            estimated_size: String::new(),
            summary: String::new(),
            error: err_line
                .trim_start_matches("E ")
                .chars()
                .take(160)
                .collect(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_env_file(contents: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = env::temp_dir().join(format!(
            "radcore-env-test-{}-{unique}.env",
            std::process::id()
        ));
        fs::write(&path, contents).unwrap();
        path
    }

    #[test]
    fn env_file_parser_handles_export_quotes_and_unrelated_lines() {
        let path = temp_env_file(
            "# comment\nnot-an-assignment\nOTHER=plain\nexport RADIANCE_API_KEY='quoted secret'\n",
        );
        assert_eq!(
            read_env_file_value(&path, "OTHER"),
            Some("plain".to_string())
        );
        assert_eq!(
            read_env_file_value(&path, "RADIANCE_API_KEY"),
            Some("quoted secret".to_string())
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn auth_backoff_rises_and_caps() {
        assert_eq!(telemetry_auth_backoff_ms(1), 5_000);
        assert_eq!(telemetry_auth_backoff_ms(2), 15_000);
        assert_eq!(telemetry_auth_backoff_ms(3), 30_000);
        assert_eq!(telemetry_auth_backoff_ms(4), 60_000);
        assert_eq!(telemetry_auth_backoff_ms(99), 60_000);
    }

    #[test]
    fn explicit_key_wins_without_reading_files() {
        assert_eq!(
            resolve_api_key(Some("  explicit  ")),
            Some("explicit".to_string())
        );
    }
}
