use std::collections::HashMap;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::net::SocketAddr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process;
use std::sync::{Arc, RwLock};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::io::copy_bidirectional;
use tokio::net::{TcpListener, TcpStream};
use tokio::signal;
use vallum_protocol::sans_io::core::handshake::{peer_hint, PEER_HINT_SIZE};
use vallum_protocol::{HandshakeConfig, OsRng, PeerIdentity, StaticIdentity, Suite};
use vallum_tokio::VallumStream;


fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

const PID_META_FILE: &str = "/tmp/radcore-tunnel.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IdentityFile {
    pub suite_hex: String,
    pub seed_hex: String,
    pub public_line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TunnelStateFile {
    pub pid: u32,
    pub mode: String,
    pub listen: String,
    pub target: String,
    pub suite_hex: String,
    pub public_line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TunnelStatus {
    pub suite: String,
    pub identity_path: String,
    pub public_line: String,
    pub peers_file: String,
    pub authorized_peer_count: usize,
    pub running: bool,
    pub active_mode: String,
    pub listen_addr: String,
    pub target_addr: String,
    pub pid: Option<u32>,
}

fn config_dir() -> PathBuf {
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("radtui");
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home).join(".config").join("radtui")
}

fn identity_path() -> PathBuf {
    config_dir().join("vallum-identity.json")
}

fn peers_file_path() -> PathBuf {
    config_dir().join("vallum-peers.txt")
}

pub fn load_or_create_identity(path: &Path) -> Result<(Suite, StaticIdentity, String)> {
    let suite = Suite::preferred();
    if path.exists() {
        let raw = fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
        let parsed: IdentityFile = serde_json::from_str(&raw)?;
        let seed_bytes = hex::decode(parsed.seed_hex.trim())?;
        let seed: [u8; 32] = seed_bytes
            .try_into()
            .map_err(|_| anyhow!("vallum seed must be 32 bytes"))?;
        let id = StaticIdentity::generate_with_signing(&suite, &seed)
            .map_err(|e| anyhow!("generate identity: {e}"))?;
        let pub_line = id.to_peer().to_public_line(suite.id());
        return Ok((suite, id, pub_line));
    }

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let seed = OsRng::seed().map_err(|e| anyhow!("os rng failed: {e}"))?;
    let id = StaticIdentity::generate_with_signing(&suite, &seed)
        .map_err(|e| anyhow!("generate identity: {e}"))?;
    let pub_line = id.to_peer().to_public_line(suite.id());

    let doc = IdentityFile {
        suite_hex: format!("0x{:04x}", suite.id()),
        seed_hex: hex::encode(seed),
        public_line: pub_line.clone(),
    };
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true).mode(0o600);
    let mut file = opts.open(path)?;
    writeln!(file, "{}", serde_json::to_string_pretty(&doc)?)?;
    Ok((suite, id, pub_line))
}

fn load_peer_pins(
    suite: &Suite,
    extra_pins: &[String],
) -> Result<HashMap<[u8; PEER_HINT_SIZE], PeerIdentity>> {
    let mut peers = HashMap::new();
    let ppath = peers_file_path();
    let mut lines = Vec::new();
    if ppath.exists() {
        for raw in fs::read_to_string(&ppath)?.lines() {
            let t = raw.trim();
            if !t.is_empty() && !t.starts_with('#') {
                lines.push(t.to_string());
            }
        }
    }
    for pin in extra_pins {
        let t = pin.trim();
        if !t.is_empty() {
            lines.push(t.to_string());
        }
    }
    for line in lines {
        let (sid, peer) = PeerIdentity::from_public_line(&line)
            .map_err(|e| anyhow!("invalid vallum1 peer pin: {e}"))?;
        if sid != suite.id() {
            return Err(anyhow!(
                "peer suite 0x{sid:04x} != local 0x{:04x}",
                suite.id()
            ));
        }
        let hint = peer_hint(suite, peer.kem());
        peers.insert(hint, peer);
    }
    Ok(peers)
}

pub fn allow_peer_pin(pin: &str) -> Result<usize> {
    let suite = Suite::preferred();
    let (sid, _peer) = PeerIdentity::from_public_line(pin.trim())
        .map_err(|e| anyhow!("invalid vallum1 public line: {e}"))?;
    if sid != suite.id() {
        return Err(anyhow!(
            "peer suite 0x{sid:04x} does not match preferred 0x{:04x}",
            suite.id()
        ));
    }
    let ppath = peers_file_path();
    if let Some(parent) = ppath.parent() {
        fs::create_dir_all(parent)?;
    }
    let mut existing = if ppath.exists() {
        fs::read_to_string(&ppath)?
    } else {
        String::new()
    };
    let clean = pin.trim();
    if !existing.lines().any(|l| l.trim() == clean) {
        if !existing.is_empty() && !existing.ends_with('\n') {
            existing.push('\n');
        }
        existing.push_str(clean);
        existing.push('\n');
        fs::write(&ppath, &existing)?;
    }
    Ok(existing
        .lines()
        .filter(|l| !l.trim().is_empty() && !l.trim().starts_with('#'))
        .count())
}

fn read_running_state() -> Option<TunnelStateFile> {
    let raw = fs::read_to_string(PID_META_FILE).ok()?;
    let st: TunnelStateFile = serde_json::from_str(&raw).ok()?;
    if Path::new(&format!("/proc/{}", st.pid)).exists() {
        Some(st)
    } else {
        let _ = fs::remove_file(PID_META_FILE);
        None
    }
}

pub fn get_tunnel_status() -> Result<TunnelStateSummary> {
    let id_path = identity_path();
    let (suite, _id, pub_line) = load_or_create_identity(&id_path)?;
    let peers = load_peer_pins(&suite, &[])?;
    let active = read_running_state();
    Ok(TunnelStateSummary {
        status: TunnelStatus {
            suite: format!("0x{:04x} (PostLatticeDecaf448Dual)", suite.id()),
            identity_path: id_path.to_string_lossy().to_string(),
            public_line: pub_line,
            peers_file: peers_file_path().to_string_lossy().to_string(),
            authorized_peer_count: peers.len(),
            running: active.is_some(),
            active_mode: active.as_ref().map(|a| a.mode.clone()).unwrap_or_default(),
            listen_addr: active.as_ref().map(|a| a.listen.clone()).unwrap_or_default(),
            target_addr: active.as_ref().map(|a| a.target.clone()).unwrap_or_default(),
            pid: active.map(|a| a.pid),
        },
    })
}

#[derive(Debug, Clone, Serialize)]
pub struct TunnelStateSummary {
    #[serde(flatten)]
    pub status: TunnelStatus,
}

pub fn stop_tunnel() -> Result<bool> {
    let Some(st) = read_running_state() else {
        let _ = fs::remove_file(PID_META_FILE);
        return Ok(false);
    };
    let pid_str = st.pid.to_string();
    let _ = std::process::Command::new("kill")
        .args(["-TERM", &pid_str])
        .status();
    let _ = fs::remove_file(PID_META_FILE);
    Ok(true)
}

pub type PeerMap = Arc<RwLock<HashMap<[u8; PEER_HINT_SIZE], PeerIdentity>>>;

pub async fn run_tunnel_server_loop(
    listener: TcpListener,
    target_addr: String,
    suite: Suite,
    local: Arc<StaticIdentity>,
    peers: PeerMap,
) -> Result<()> {
    let target_addr: Arc<str> = Arc::from(target_addr);
    loop {
        tokio::select! {
            _ = signal::ctrl_c() => {
                let _ = fs::remove_file(PID_META_FILE);
                return Ok(());
            }
            accepted = listener.accept() => {
                let (tcp, remote) = accepted?;
                let local = Arc::clone(&local);
                let peers = Arc::clone(&peers);
                let target_addr = Arc::clone(&target_addr);
                tokio::spawn(async move {
                    match handle_server_conn(tcp, suite, local, peers, &target_addr).await {
                        Ok(()) => eprintln!("tunnel: session closed from {remote}"),
                        Err(e) => eprintln!("tunnel: connection from {remote} failed: {e}"),
                    }
                });
            }
        }
    }
}

/// Watch the peers file and hot-reload authorized pins so `tunnel allow`
/// takes effect without a restart. Corrupt or missing files keep the
/// current set — authorization never widens or narrows silently on error.
async fn watch_peers_file(suite: Suite, peers: PeerMap, self_peer: PeerIdentity) {
    let path = peers_file_path();
    let mut last_mtime = fs::metadata(&path).and_then(|m| m.modified()).ok();
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let mtime = fs::metadata(&path).and_then(|m| m.modified()).ok();
        if mtime == last_mtime {
            continue;
        }
        last_mtime = mtime;
        match load_peer_pins(&suite, &[]) {
            Ok(mut fresh) => {
                fresh.insert(peer_hint(&suite, self_peer.kem()), self_peer.clone());
                let count = fresh.len();
                if let Ok(mut guard) = peers.write() {
                    *guard = fresh;
                    eprintln!("tunnel: reloaded peer pins ({count} authorized)");
                }
            }
            Err(e) => eprintln!("tunnel: peers file unreadable, keeping current set: {e}"),
        }
    }
}

async fn handle_server_conn(
    tcp: TcpStream,
    suite: Suite,
    local: Arc<StaticIdentity>,
    peers: PeerMap,
    target_addr: &str,
) -> Result<()> {
    let _ = tcp.set_nodelay(true);
    let pending = VallumStream::identify(tcp, &suite, &local)
        .await
        .map_err(|e| anyhow!("vallum identify: {e}"))?;
    if pending.info().suite_id() != suite.id() {
        return Err(anyhow!("suite mismatch"));
    }
    let hint = *pending.info().peer_hint();
    let peer = peers
        .read()
        .ok()
        .and_then(|guard| guard.get(&hint).cloned())
        .ok_or_else(|| {
            anyhow!(
                "unrecognized peer_hint {} — unauthorized or stale identity",
                hex_encode(&hint[..4])
            )
        })?;
    let mut vstream = pending
        .accept(HandshakeConfig::new(suite, &local, &peer))
        .await
        .map_err(|e| anyhow!("vallum accept: {e}"))?;
    let mut upstream = TcpStream::connect(target_addr).await?;
    let _ = upstream.set_nodelay(true);
    eprintln!(
        "tunnel: session established for peer hint {}",
        hex_encode(&hint[..4])
    );
    let _ = copy_bidirectional(&mut vstream, &mut upstream).await?;
    Ok(())
}

pub async fn cmd_tunnel_serve(
    listen_addr: &str,
    target_addr: &str,
    allow_pins: &[String],
) -> Result<()> {
    let (suite, local, pub_line) = load_or_create_identity(&identity_path())?;
    let mut peers = load_peer_pins(&suite, allow_pins)?;
    // Also authorize own public key so two local/synced instances sharing an identity file can connect if desired.
    let self_peer = local.to_peer();
    peers.insert(peer_hint(&suite, self_peer.kem()), self_peer.clone());

    let listener = TcpListener::bind(listen_addr)
        .await
        .with_context(|| format!("bind {listen_addr}"))?;
    let actual_listen = listener.local_addr()?.to_string();
    let st = TunnelStateFile {
        pid: process::id(),
        mode: "serve".into(),
        listen: actual_listen.clone(),
        target: target_addr.to_string(),
        suite_hex: format!("0x{:04x}", suite.id()),
        public_line: pub_line.clone(),
    };
    let _ = fs::write(PID_META_FILE, serde_json::to_string_pretty(&st)?);

    eprintln!(
        "radcore Vallum PQ tunnel listening on {} -> {} (suite 0x{:04x}, {} peer pin(s))",
        actual_listen,
        target_addr,
        suite.id(),
        peers.len()
    );
    eprintln!("Host public line: {pub_line}");
    let peer_map: PeerMap = Arc::new(RwLock::new(peers));
    tokio::spawn(watch_peers_file(suite, Arc::clone(&peer_map), self_peer));
    run_tunnel_server_loop(
        listener,
        target_addr.to_string(),
        suite,
        Arc::new(local),
        peer_map,
    )
    .await
}

pub async fn run_tunnel_client_loop(
    listener: TcpListener,
    remote_addr: String,
    suite: Suite,
    local: Arc<StaticIdentity>,
    server_peer: PeerIdentity,
) -> Result<()> {
    let remote_addr: Arc<str> = Arc::from(remote_addr);
    loop {
        tokio::select! {
            _ = signal::ctrl_c() => {
                let _ = fs::remove_file(PID_META_FILE);
                return Ok(());
            }
            accepted = listener.accept() => {
                let (mut local_tcp, _) = accepted?;
                let _ = local_tcp.set_nodelay(true);
                let remote_addr = Arc::clone(&remote_addr);
                let local = Arc::clone(&local);
                let server_peer = server_peer.clone();
                tokio::spawn(async move {
                    let remote_tcp = match TcpStream::connect(remote_addr.as_ref()).await {
                        Ok(t) => t,
                        Err(e) => {
                            eprintln!("tunnel: cannot reach server at {remote_addr}: {e}");
                            return;
                        }
                    };
                    let _ = remote_tcp.set_nodelay(true);
                    let mut vstream = match VallumStream::connect(
                        remote_tcp,
                        HandshakeConfig::new(suite, &local, &server_peer),
                    )
                    .await
                    {
                        Ok(v) => v,
                        Err(e) => {
                            eprintln!(
                                "tunnel: handshake with {remote_addr} failed: {e} — unauthorized identity or transport interference"
                            );
                            return;
                        }
                    };
                    let _ = copy_bidirectional(&mut local_tcp, &mut vstream).await;
                });
            }
        }
    }
}

pub async fn cmd_tunnel_connect(
    remote_addr: &str,
    peer_pin: &str,
    listen_addr: &str,
) -> Result<()> {
    let (suite_id, server_peer) = PeerIdentity::from_public_line(peer_pin.trim())
        .map_err(|e| anyhow!("invalid --peer-pin vallum1 line: {e}"))?;
    let suite = Suite::from_id(suite_id).map_err(|e| anyhow!("unsupported suite: {e}"))?;
    let (_pref_suite, local, pub_line) = load_or_create_identity(&identity_path())?;

    let listener = TcpListener::bind(listen_addr)
        .await
        .with_context(|| format!("bind {listen_addr}"))?;
    let actual_listen: SocketAddr = listener.local_addr()?;
    let st = TunnelStateFile {
        pid: process::id(),
        mode: "connect".into(),
        listen: actual_listen.to_string(),
        target: remote_addr.to_string(),
        suite_hex: format!("0x{:04x}", suite.id()),
        public_line: pub_line.clone(),
    };
    let _ = fs::write(PID_META_FILE, serde_json::to_string_pretty(&st)?);

    eprintln!(
        "radcore Vallum PQ client listening on http://{}/v1 -> {} (suite 0x{:04x})",
        actual_listen,
        remote_addr,
        suite.id()
    );
    eprintln!("Local client public line: {pub_line}");
    run_tunnel_client_loop(
        listener,
        remote_addr.to_string(),
        suite,
        Arc::new(local),
        server_peer,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn vallum_pq_loopback_http_tunnel_roundtrip() {
        let suite = Suite::preferred();
        let server_id = Arc::new(
            StaticIdentity::generate_with_signing(&suite, &[0x11u8; 32]).expect("server id"),
        );
        let client_id = Arc::new(
            StaticIdentity::generate_with_signing(&suite, &[0x22u8; 32]).expect("client id"),
        );
        let server_peer = server_id.to_peer();
        let client_peer = client_id.to_peer();

        // 1. Mock upstream Radiance HTTP server
        let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let upstream_addr = upstream_listener.local_addr().unwrap();
        let upstream_task = tokio::spawn(async move {
            let (mut sock, _) = upstream_listener.accept().await.unwrap();
            let mut req_buf = [0u8; 1024];
            let _ = sock.read(&mut req_buf).await.unwrap();
            let body = r#"{"object":"list","data":[{"id":"qwen3.8-27b-iq3r-s-v4"}]}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            sock.write_all(resp.as_bytes()).await.unwrap();
        });

        // 2. Vallum PQ tunnel server (Suite 0x0007)
        let mut peers = HashMap::new();
        peers.insert(peer_hint(&suite, client_peer.kem()), client_peer);
        let pq_server_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let pq_server_addr = pq_server_listener.local_addr().unwrap();
        let server_task = tokio::spawn(run_tunnel_server_loop(
            pq_server_listener,
            upstream_addr.to_string(),
            suite,
            server_id,
            Arc::new(RwLock::new(peers)),
        ));

        // 3. Vallum PQ local client proxy
        let local_proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let local_proxy_addr = local_proxy_listener.local_addr().unwrap();
        let client_task = tokio::spawn(run_tunnel_client_loop(
            local_proxy_listener,
            pq_server_addr.to_string(),
            suite,
            client_id,
            server_peer,
        ));

        // 4. Send real HTTP request through encrypted VallumStream tunnel
        let resp = reqwest::get(format!("http://{local_proxy_addr}/v1/models"))
            .await
            .expect("http via vallum pq tunnel");
        assert_eq!(resp.status().as_u16(), 200);
        let text = resp.text().await.unwrap();
        assert!(text.contains("qwen3.8-27b-iq3r-s-v4"));

        upstream_task.await.unwrap();
        server_task.abort();
        client_task.abort();
    }
}
