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
use sha3::{Digest, Sha3_256};
use tokio::io::{copy_bidirectional, AsyncWriteExt};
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
    #[serde(default)]
    pub sessions_total: u64,
    #[serde(default)]
    pub sessions_active: u64,
    #[serde(default)]
    pub last_session_unix: u64,
    #[serde(default)]
    pub last_attested_pin: String,
}

/* Session telemetry — security made tangible. The daemon records session lifecycle
 * events to a small json book so observers (the status command, the TUI's aegis pulse)
 * see handshakes as facts without scraping journals. Written atomically; loss is
 * cosmetic, never load-bearing — readers treat absence as zero. */
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SessionBook {
    pub total: u64,
    pub active: u64,
    pub last_established_unix: u64,
    #[serde(default)]
    pub last_peer_hint: String,
    #[serde(default)]
    pub last_attested_pin: String,
}

fn session_book_path() -> PathBuf {
    config_dir().join("tunnel-sessions.json")
}

fn session_book_update(f: impl Fn(&mut SessionBook)) {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    let _guard = match LOCK.get_or_init(|| std::sync::Mutex::new(())).lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    };
    let path = session_book_path();
    let mut book: SessionBook = std::fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    f(&mut book);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    if book.last_established_unix == 0 {
        book.last_established_unix = now;
    }
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    if let Ok(body) = serde_json::to_string(&book) {
        if std::fs::write(&tmp, body).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn session_book_read() -> Option<SessionBook> {
    std::fs::read_to_string(session_book_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

fn config_dir() -> PathBuf {
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("empyrean").join("mesh");
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home).join(".config").join("empyrean").join("mesh")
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
    let book = session_book_read();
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
            sessions_total: book.as_ref().map(|b| b.total).unwrap_or(0),
            sessions_active: book.as_ref().map(|b| b.active).unwrap_or(0),
            last_session_unix: book.as_ref().map(|b| b.last_established_unix).unwrap_or(0),
            last_attested_pin: book.as_ref().map(|b| b.last_attested_pin.clone()).unwrap_or_default(),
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
    mesh_attest: bool,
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
                    match handle_server_conn(tcp, suite, local, peers, &target_addr, mesh_attest).await {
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

/// The pin fingerprint ADR-0076 attests with: SHA3-256 hex of the peer's canonical
/// `vallum1:` public line — exactly the pasteable artifact, utf-8 bytes, no trailing
/// whitespace. One definition, one canonicalization: what this computes is what the
/// operator registers in the fleet's keyring, and what `tunnel pin-fingerprints` prints.
pub fn pin_fingerprint(suite: &Suite, peer: &PeerIdentity) -> String {
    let line = peer.to_public_line(suite.id());
    let digest = Sha3_256::digest(line.as_bytes());
    hex_encode(&digest)
}

/// The state directory the fleet's keyring lives in — resolution mirrors keyring.cpp's
/// exactly, because the provenance file must land where the fleet looks for it.
fn presence_key_store() -> Result<PathBuf> {
    Ok(config_dir().join("presence-keys.json"))
}

fn fleet_state_dir() -> PathBuf {
    if let Ok(p) = env::var("EMPYREAN_STATE_DIR") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    if let Ok(p) = env::var("RADIANCE_STATE_DIR") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    let home = env::var("HOME").unwrap_or_else(|_| "/tmp".into());
    PathBuf::from(home).join(".cache").join("empyrean")
}

/// The bridge's half of the provenance channel: generate the 256-bit token once into
/// <state>/mesh-provenance (0600), read it back on every later call. The fleet refuses
/// every attestation while this file is absent or mismatched, so a provisioning failure
/// here fails closed — the mesh simply has no access until the file is right.
pub fn provision_provenance_token() -> Result<String> {
    let dir = fleet_state_dir();
    fs::create_dir_all(&dir)?;
    let path = dir.join("mesh-provenance");
    if path.exists() {
        let raw = fs::read_to_string(&path)?;
        let token = raw.trim().to_string();
        if token.len() == 64 && token.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(token);
        }
        return Err(anyhow!(
            "{} exists but is not a 64-char hex token — investigate rather than overwrite:              a mismatched file is exactly what a failed attestation looks like",
            path.display()
        ));
    }
    let seed = OsRng::seed().map_err(|e| anyhow!("os rng failed: {e}"))?;
    let token = hex_encode(&seed);
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true).mode(0o600);
    match opts.open(&path) {
        Ok(mut f) => {
            writeln!(f, "{token}")?;
        }
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
            /* Another bridge process provisioned first — theirs is the token, which is the
             * correct outcome: one token per box, whoever writes it first. */
            let raw = fs::read_to_string(&path)?;
            return Ok(raw.trim().to_string());
        }
        Err(e) => return Err(e.into()),
    }
    Ok(token)
}

async fn handle_server_conn(
    tcp: TcpStream,
    suite: Suite,
    local: Arc<StaticIdentity>,
    peers: PeerMap,
    target_addr: &str,
    mesh_attest: bool,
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
    /* ADR-0075 provisioning: exactly one frame inside the tunnel's own integrity
     * protection, before any application byte. The serve side is the pairwise key's
     * mint of record — generation is deterministic-per-relationship, never racy;
     * the frame re-sends every session (37 bytes, nothing) so a connect side that
     * lost its cache self-heals, and the receiver's first-write-wins makes the
     * repeat a no-op. */
    {
        let fp = pin_fingerprint(&suite, &peer);
        let key = presence_key_store()
            .and_then(|path| crate::presence::PresenceKeyStore::load(path))
            .and_then(|mut store| store.get_or_mint(&fp));
        match key {
            Ok(k) => {
                let frame = crate::presence::encode_provision_frame(&k);
                vstream.write_all(&frame).await?;
            }
            Err(e) => {
                /* the provisioning frame is not optional decoration: the connect side
                 * frames on exactly one frame before any application byte, so a session
                 * without it wedges the peer against read_exact. closing here fails the
                 * session loudly at establishment — the correct end of the hierarchy
                 * next to silent corruption. practically unreachable: the store creates
                 * its own parents and a writable home is a precondition of everything. */
                eprintln!("tunnel: presence provisioning failed, closing session rather than wedging the peer: {e}");
                return Ok(());
            }
        }
    }
    let mut upstream = TcpStream::connect(target_addr).await?;
    let _ = upstream.set_nodelay(true);
    /* ADR-0076's prelude: exactly one attestation line into the fresh upstream connection
     * BEFORE a single client byte is spliced. The client's stream never occupies the
     * attestation position, so there is nothing to scrub — the channel is honest by
     * construction. The fingerprint is public material and may be logged; the token,
     * never. */
    if mesh_attest {
        let token = provision_provenance_token()
            .map_err(|e| anyhow!("provenance provisioning: {e}"))?;
        let fp = pin_fingerprint(&suite, &peer);
        let prelude = format!("VALLUM-ATTEST {fp} {token}\r\n");
        upstream.write_all(prelude.as_bytes()).await?;
        let hint_hex = hex_encode(&hint[..4]);
        eprintln!(
            "tunnel: session established for peer hint {} — attested as pin {}…{}",
            hint_hex,
            &fp[..8],
            &fp[fp.len() - 4..]
        );
        session_book_update(|b| {
            b.total += 1;
            b.active += 1;
            b.last_peer_hint = hint_hex.clone();
            b.last_attested_pin = fp[..16].to_string();
            b.last_established_unix = 0; // the writer fills the clock
        });
    } else {
        let hint_hex = hex_encode(&hint[..4]);
        eprintln!("tunnel: session established for peer hint {}", hint_hex);
        session_book_update(|b| {
            b.total += 1;
            b.active += 1;
            b.last_peer_hint = hint_hex.clone();
            b.last_attested_pin.clear();
            b.last_established_unix = 0;
        });
    }
    let splice = copy_bidirectional(&mut vstream, &mut upstream).await;
    session_book_update(|b| {
        b.active = b.active.saturating_sub(1);
    });
    let _ = splice;
    Ok(())
}

pub async fn cmd_tunnel_serve(
    listen_addr: &str,
    target_addr: &str,
    allow_pins: &[String],
    mesh_attest: bool,
) -> Result<()> {
    let (suite, local, pub_line) = load_or_create_identity(&identity_path())?;
    if mesh_attest {
        provision_provenance_token().map_err(|e| {
            anyhow!("mesh attestation needs the provenance file provisioned: {e}")
        })?;
        eprintln!("tunnel: ADR-0076 mesh attestation ON — peers attest by pin at the ingress");
    }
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
        "empyrean-mesh Vallum PQ tunnel listening on {} -> {} (suite 0x{:04x}, {} peer pin(s))",
        actual_listen,
        target_addr,
        suite.id(),
        peers.len()
    );
    eprintln!("Host public line: {pub_line}");
    let peer_map: PeerMap = Arc::new(RwLock::new(peers));
    tokio::spawn(watch_peers_file(suite, Arc::clone(&peer_map), self_peer));
    /* ADR-0075: presence emission while serving — keyed beacons for every cached
     * pairwise key, so pinned peers learn this machine's current endpoint when
     * DHCP shuffles it. Ingestion runs on the same socket: the mesh is symmetric. */
    if let Ok(store_path) = presence_key_store() {
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
        let own_fp = pin_fingerprint(&suite, &local.to_peer());
        tokio::spawn(crate::presence::run_presence_driver(
            store_path,
            crate::presence::new_discovery_table(),
            port,
            own_fp,
        ));
    }
    run_tunnel_server_loop(
        listener,
        target_addr.to_string(),
        suite,
        Arc::new(local),
        peer_map,
        mesh_attest,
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
    /* ADR-0075 discovery: ingestion runs here — the connect side is exactly where
     * presence matters most. Dialed addresses resolve through the discovery table
     * first; the configured endpoint is bootstrap, not requirement. */
    let discovery = crate::presence::new_discovery_table();
    if let Ok(store_path) = presence_key_store() {
        let own_fp = pin_fingerprint(&suite, &local.to_peer());
        tokio::spawn(crate::presence::run_presence_driver(
            store_path,
            Arc::clone(&discovery),
            0,
            own_fp,
        ));
    }
    let server_fp = pin_fingerprint(&suite, &server_peer);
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
                let discovery = Arc::clone(&discovery);
                let server_fp = server_fp.clone();
                tokio::spawn(async move {
                    let dial = crate::presence::resolve_dial_addr(&discovery, &server_fp, &remote_addr);
                    let remote_tcp = match TcpStream::connect(dial.as_str()).await {
                        Ok(t) => t,
                        Err(e) => {
                            eprintln!("tunnel: cannot reach server at {dial}: {e}");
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
                    /* ADR-0075 provisioning, receiver side: read exactly one frame
                     * before splicing. Adoption is first-write-wins — a cached key
                     * is never overwritten by the wire; a mismatch is continuity
                     * break evidence and surfaces loudly, never silently resolves. */
                    {
                        use tokio::io::AsyncReadExt;
                        let mut frame = [0u8; crate::presence::PROVISION_FRAME_LEN];
                        match vstream.read_exact(&mut frame).await {
                            Ok(_) => match crate::presence::decode_provision_frame(&frame) {
                                Ok(key) => {
                                    let fp = pin_fingerprint(&suite, &server_peer);
                                    if let Ok(path) = presence_key_store() {
                                        match crate::presence::PresenceKeyStore::load(path) {
                                            Ok(mut store) => {
                                                match store.get(&fp) {
                                                    Some(existing) if *existing != key => {
                                                        eprintln!(
                                                            "tunnel: PRESENCE KEY CONTINUITY BREAK — the peer provisioned a different key than the one cached. stale-key compromise or store loss; investigate before trusting presence."
                                                        );
                                                    }
                                                    Some(_) => {}
                                                    None => match store.adopt_if_absent(&fp, key) {
                                                        Ok(true) => eprintln!("tunnel: presence key provisioned for peer {}…", &fp[..8]),
                                                        Ok(false) => {}
                                                        Err(e) => eprintln!("tunnel: presence key adoption failed: {e}"),
                                                    },
                                                }
                                            }
                                            Err(e) => eprintln!("tunnel: presence key store unusable: {e}"),
                                        }
                                    }
                                }
                                Err(e) => {
                                    /* the 37 bytes consumed were not a frame — meaning they
                                     * were application bytes, and the stream is desynchronized
                                     * beyond recovery. version skew (pre-VRL1 serve) or defect;
                                     * either way continuing corrupts silently, closing is loud */
                                    eprintln!("tunnel: provisioning frame rejected ({e}) — closing desynchronized session");
                                    return;
                                }
                            },
                            Err(e) => {
                                eprintln!("tunnel: provisioning read failed: {e}");
                                return;
                            }
                        }
                    }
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
        "empyrean-mesh Vallum PQ client listening on http://{}/v1 -> {} (suite 0x{:04x})",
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
        /* isolation before anything else: the serve loop provisions presence keys
         * through config_dir(), and an unisolated test mints ephemeral key material
         * straight into the operator's real store — proven live, two pollution keys
         * in production from exactly this path. env mutation is process-global, but
         * no other test in this binary reads config_dir, so the race is theoretical. */
        let scratch = std::env::temp_dir().join(format!("radcore-tunnel-test-{}", std::process::id()));
        std::fs::create_dir_all(&scratch).unwrap();
        unsafe { std::env::set_var("XDG_CONFIG_HOME", &scratch) };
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
            false,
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

/// The operator's registration aid: every fingerprint the fleet might need to know,
/// self first — the local identity is a mesh member like any other when it tunnels.
pub fn cmd_pin_fingerprints() -> Result<String> {
    let (suite, local, pub_line) = load_or_create_identity(&identity_path())?;
    let mut out = String::new();
    let self_fp = pin_fingerprint(&suite, &local.to_peer());
    out.push_str(&format!("self\t{self_fp}\t{pub_line}\n"));
    let peers = load_peer_pins(&suite, &[])?;
    for peer in peers.values() {
        let fp = pin_fingerprint(&suite, peer);
        out.push_str(&format!(
            "peer\t{fp}\t{}\n",
            peer.to_public_line(suite.id())
        ));
    }
    Ok(out)
}
