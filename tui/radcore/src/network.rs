use std::fs;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::process::Command;
use tokio::time::timeout;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TailscalePeer {
    pub name: String,
    pub ip: String,
    pub online: bool,
    pub os: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct NetworkStatus {
    pub lan_ip: String,
    pub lan_subnet: String,
    pub ufw_enabled: bool,
    pub tailscale_online: bool,
    pub tailscale_ip: String,
    pub tailscale_host: String,
    pub tailscale_dns_name: String,
    pub tailscale_https_url: String,
    pub tailscale_peers: Vec<TailscalePeer>,
}

pub fn derive_lan_subnet(lan_ip: &str) -> String {
    let parts: Vec<&str> = lan_ip.trim().split('.').collect();
    if parts.len() == 4 && parts.iter().all(|p| p.parse::<u8>().is_ok()) {
        format!("{}.{}.{}.0/24", parts[0], parts[1], parts[2])
    } else {
        "192.168.1.0/24".to_string()
    }
}

fn check_ufw_enabled() -> bool {
    let Ok(raw) = fs::read_to_string("/etc/ufw/ufw.conf") else {
        return false;
    };
    raw.lines().any(|l| {
        let t = l.trim();
        !t.starts_with('#') && t.eq_ignore_ascii_case("ENABLED=yes")
    })
}

async fn run_cmd_timeout(prog: &str, args: &[&str], ms: u64) -> Option<String> {
    let fut = Command::new(prog).args(args).output();
    let out = timeout(Duration::from_millis(ms), fut).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}

pub fn parse_tailscale_serve_https(raw_json: &str, local_port: u16) -> String {
    let Ok(val) = serde_json::from_str::<serde_json::Value>(raw_json) else {
        return String::new();
    };
    let Some(web) = val.get("Web").and_then(|v| v.as_object()) else {
        return String::new();
    };
    let expected = [
        format!("http://127.0.0.1:{local_port}"),
        format!("http://localhost:{local_port}"),
    ];
    for (host_port, cfg) in web {
        let proxy = cfg
            .get("Handlers")
            .and_then(|h| h.get("/"))
            .and_then(|r| r.get("Proxy"))
            .and_then(|p| p.as_str())
            .unwrap_or("")
            .trim_end_matches('/');
        if !expected.iter().any(|e| e == proxy) {
            continue;
        }
        if let Some((host, port)) = host_port.rsplit_once(':') {
            return if port == "443" {
                format!("https://{host}")
            } else {
                format!("https://{host}:{port}")
            };
        }
    }
    String::new()
}

pub async fn collect_network_status(local_port: u16) -> NetworkStatus {
    let (lan_raw, ts_raw, ts_serve_raw) = tokio::join!(
        run_cmd_timeout("hostname", &["-I"], 800),
        run_cmd_timeout("tailscale", &["status", "--json"], 1200),
        run_cmd_timeout("tailscale", &["serve", "status", "--json"], 1000),
    );

    let lan_ip = lan_raw
        .unwrap_or_default()
        .split_whitespace()
        .find(|ip| ip.contains('.') && !ip.starts_with("100.") && !ip.starts_with("127."))
        .unwrap_or("127.0.0.1")
        .to_string();
    let lan_subnet = derive_lan_subnet(&lan_ip);
    let ufw_enabled = check_ufw_enabled();

    let mut tailscale_online = false;
    let mut tailscale_ip = String::new();
    let mut tailscale_host = String::new();
    let mut tailscale_dns_name = String::new();
    let mut tailscale_peers = Vec::new();

    if let Some(raw) = ts_raw {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            let state = v.get("BackendState").and_then(|s| s.as_str()).unwrap_or("");
            if let Some(self_obj) = v.get("Self") {
                tailscale_host = self_obj
                    .get("HostName")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .to_string();
                tailscale_dns_name = self_obj
                    .get("DNSName")
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .trim_end_matches('.')
                    .to_string();
                tailscale_ip = self_obj
                    .get("TailscaleIPs")
                    .and_then(|a| a.as_array())
                    .and_then(|a| a.first())
                    .and_then(|s| s.as_str())
                    .unwrap_or("")
                    .to_string();
            }
            tailscale_online = state == "Running" && !tailscale_ip.is_empty();

            if let Some(peers) = v.get("Peer").and_then(|p| p.as_object()) {
                for peer in peers.values() {
                    let name = peer
                        .get("HostName")
                        .and_then(|s| s.as_str())
                        .unwrap_or("peer")
                        .to_string();
                    let ip = peer
                        .get("TailscaleIPs")
                        .and_then(|a| a.as_array())
                        .and_then(|a| a.first())
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_string();
                    let online = peer.get("Online").and_then(|b| b.as_bool()).unwrap_or(false);
                    let os = peer
                        .get("OS")
                        .and_then(|s| s.as_str())
                        .unwrap_or("")
                        .to_string();
                    tailscale_peers.push(TailscalePeer { name, ip, online, os });
                }
                tailscale_peers.sort_by(|a, b| b.online.cmp(&a.online).then(a.name.cmp(&b.name)));
            }
        }
    }

    let tailscale_https_url = ts_serve_raw
        .as_deref()
        .map(|s| parse_tailscale_serve_https(s, local_port))
        .unwrap_or_default();

    NetworkStatus {
        lan_ip,
        lan_subnet,
        ufw_enabled,
        tailscale_online,
        tailscale_ip,
        tailscale_host,
        tailscale_dns_name,
        tailscale_https_url,
        tailscale_peers,
    }
}
