//! ADR-0075 LAN presence — the radcore edge: provisioning inside the tunnel,
//! keyed beacon emission while serving, ingestion-driven discovery while
//! connecting. The crate (vallum-reach) owns wire format and acceptance;
//! this module owns sockets, cadence, and the wall clock — exactly the
//! division the ADR draws.

use std::collections::HashMap;
use std::fs;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, UdpSocket};
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::{anyhow, Result};
use vallum_reach::presence::{
    decode_presence, derive_directional_key, encode_presence, PresenceEndpoint, PresenceEvent,
    PresenceKey, PresenceMachine,
};

/// The multicast group + port, shared with the VPN product's tier-1 listener
/// so one socket shape serves both. TTL 1, segment-confined.
pub const LAN_GROUP: Ipv4Addr = Ipv4Addr::new(239, 255, 73, 17);
pub const LAN_PORT: u16 = 51822;

/// Capability class bit: this machine offers a tunnel service. Coarse on
/// purpose — capabilities are integrity-protected, not confidential.
pub const CAP_TUNNEL_SERVICE: u8 = 0x01;

const BEACON_INTERVAL: Duration = Duration::from_millis(1500);
const PROVISION_MAGIC: &[u8; 4] = b"VPR1";
const PROVISION_TYPE_KEY: u8 = 0x01;
/// magic + type + one 256-bit key — the single-datagram invariant made literal.
pub const PROVISION_FRAME_LEN: usize = 4 + 1 + 32;

/// OS randomness without a new dependency: /dev/urandom is the correct source
/// on every platform this mesh runs on.
fn fill_random(buf: &mut [u8]) -> Result<()> {
    use std::io::Read;
    let mut f = fs::File::open("/dev/urandom")?;
    f.read_exact(buf)?;
    Ok(())
}

/// A pairwise presence-key store: pin fingerprint → key material. 0600 on
/// disk beside the peers file; keys are symmetric secrets, unlike the pins
/// themselves, so the file gets the same custody treatment as a private key.
pub struct PresenceKeyStore {
    path: PathBuf,
    keys: HashMap<String, [u8; 32]>,
}

impl PresenceKeyStore {
    pub fn load(path: PathBuf) -> Result<Self> {
        let keys = match fs::read_to_string(&path) {
            Ok(text) => {
                let raw: HashMap<String, String> = serde_json::from_str(&text)
                    .map_err(|e| anyhow!("presence key store corrupt: {e}"))?;
                let mut out = HashMap::new();
                for (fp, hexkey) in raw {
                    let bytes = hex::decode(&hexkey)
                        .map_err(|e| anyhow!("presence key for {fp} is not hex: {e}"))?;
                    let arr: [u8; 32] = bytes
                        .try_into()
                        .map_err(|_| anyhow!("presence key for {fp} is not 32 bytes"))?;
                    out.insert(fp, arr);
                }
                out
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => HashMap::new(),
            Err(e) => return Err(anyhow!("presence key store unreadable: {e}")),
        };
        Ok(Self { path, keys })
    }

    pub fn get(&self, fingerprint: &str) -> Option<&[u8; 32]> {
        self.keys.get(fingerprint)
    }

    /// First-write-wins adoption: an existing key is never overwritten by
    /// provisioning. Returns true when the key was newly stored.
    pub fn adopt_if_absent(&mut self, fingerprint: &str, key: [u8; 32]) -> Result<bool> {
        if self.keys.contains_key(fingerprint) {
            return Ok(false);
        }
        self.keys.insert(fingerprint.to_string(), key);
        self.persist()?;
        Ok(true)
    }

    /// The serve side's generation path: mint once, persist, reuse forever.
    /// Re-pairing rotates; losing the store is the continuity break the ADR
    /// surfaces rather than silently papers over.
    pub fn get_or_mint(&mut self, fingerprint: &str) -> Result<[u8; 32]> {
        if let Some(k) = self.keys.get(fingerprint) {
            return Ok(*k);
        }
        let mut key = [0u8; 32];
        fill_random(&mut key)?;
        self.keys.insert(fingerprint.to_string(), key);
        self.persist()?;
        Ok(key)
    }

    fn persist(&self) -> Result<()> {
        /* first-ever runs have no config dir at all — a missing parent must not
         * defeat provisioning, because the connect side frames on it unconditionally */
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent)?;
        }
        let raw: HashMap<&String, String> =
            self.keys.iter().map(|(k, v)| (k, hex::encode(v))).collect();
        let text = serde_json::to_string_pretty(&raw)?;
        let tmp = self.path.with_extension("tmp");
        fs::write(&tmp, text)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }

    pub fn fingerprints(&self) -> Vec<String> {
        self.keys.keys().cloned().collect()
    }
}

/// Encode the provisioning frame the serve side writes inside every tunnel
/// session before any application byte: one datagram, one type tag, one key.
pub fn encode_provision_frame(key: &[u8; 32]) -> [u8; PROVISION_FRAME_LEN] {
    let mut frame = [0u8; PROVISION_FRAME_LEN];
    frame[..4].copy_from_slice(PROVISION_MAGIC);
    frame[4] = PROVISION_TYPE_KEY;
    frame[5..].copy_from_slice(key);
    frame
}

/// Decode the frame strictly — exact length, exact magic, known type.
pub fn decode_provision_frame(bytes: &[u8]) -> Result<[u8; 32]> {
    if bytes.len() != PROVISION_FRAME_LEN {
        return Err(anyhow!("provisioning frame length {} != {PROVISION_FRAME_LEN}", bytes.len()));
    }
    if &bytes[..4] != PROVISION_MAGIC {
        return Err(anyhow!("provisioning frame magic mismatch"));
    }
    if bytes[4] != PROVISION_TYPE_KEY {
        return Err(anyhow!("provisioning frame type unknown"));
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&bytes[5..]);
    Ok(key)
}

/// The discovery table presence events feed: fingerprint → candidate
/// endpoints and the moment they last verified. Connect-mode dialing prefers
/// these over configured endpoints — DHCP churn stops being a silent failure.
pub type DiscoveryTable = Arc<RwLock<HashMap<String, (Vec<SocketAddr>, Instant)>>>;

pub fn new_discovery_table() -> DiscoveryTable {
    Arc::new(RwLock::new(HashMap::new()))
}

/// The machine's primary LAN IPv4 by the no-traffic connect trick — one
/// candidate is enough; path validation chooses among candidates anyway.
pub fn primary_lan_ipv4() -> Option<Ipv4Addr> {
    let sock = UdpSocket::bind(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    sock.connect(SocketAddrV4::new(LAN_GROUP, LAN_PORT)).ok()?;
    match sock.local_addr().ok()? {
        SocketAddr::V4(a) if !a.ip().is_loopback() => Some(*a.ip()),
        _ => None,
    }
}

fn millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The presence driver: one task owning the multicast socket, emitting keyed
/// beacons per cached pairwise key on cadence, ingesting into the crate's
/// machine and applying events to the discovery table. `emit_port` is the
/// tunnel service port advertised in our own beacons; 0 means this instance
/// is connect-only and emits nothing (ingestion still runs — discovery
/// matters most exactly there).
pub async fn run_presence_driver(
    store_path: PathBuf,
    table: DiscoveryTable,
    emit_port: u16,
    own_fp: String,
) {
    eprintln!("presence: driver starting (emit_port {emit_port})");
    // reuse-address matters: the VPN product shares this group, and co-hosted
    // radcore instances must not evict each other from it
    let s2 = match socket2::Socket::new(socket2::Domain::IPV4, socket2::Type::DGRAM, None) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("presence: cannot create the LAN socket — discovery disabled: {e}");
            return;
        }
    };
    let _ = s2.set_reuse_address(true);
    if let Err(e) = s2.bind(&SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, LAN_PORT).into()) {
        eprintln!("presence: cannot bind the LAN socket — discovery disabled: {e}");
        return;
    }
    let socket: UdpSocket = s2.into();
    if let Err(e) = socket.join_multicast_v4(&LAN_GROUP, &Ipv4Addr::UNSPECIFIED) {
        eprintln!("presence: cannot join the LAN group — discovery disabled: {e}");
        return;
    }
    let _ = socket.set_multicast_ttl_v4(1);
    let _ = socket.set_multicast_loop_v4(true);
    let _ = socket.set_nonblocking(true);
    let group = SocketAddr::V4(SocketAddrV4::new(LAN_GROUP, LAN_PORT));

    let mut machine = PresenceMachine::new(Default::default()).expect("default config validates");
    let mut pin_index: HashMap<usize, String> = HashMap::new();
    let mut pinned_fps: Vec<String> = Vec::new();
    /* no source-address filtering: directional keys make reflection fail
     * verification cryptographically, so filtering would only kill co-hosted
     * presence — indistinguishable by source IP on one machine, exactly the
     * case the ADR's loopback-on emission discipline exists for */

    let mut last_beacon = Instant::now() - BEACON_INTERVAL;
    let mut last_sync = Instant::now() - BEACON_INTERVAL;
    let mut cached_store: Option<PresenceKeyStore> = None;
    let mut announced = false;
    let mut last_poll = Instant::now();
    let mut buf = [0u8; 1500];

    loop {
        // ingestion — drain the socket, feed the machine, apply events
        loop {
            match socket.recv_from(&mut buf) {
                Ok((len, from)) => {
                    let src = match from {
                        SocketAddr::V4(a) => *a.ip(),
                        SocketAddr::V6(_) => continue,
                    };
                    let events = machine.ingest(millis(), src, &buf[..len]);
                    for event in events {
                        if let PresenceEvent::Present { pin, endpoints, .. } = event {
                            if let Some(fp) = pin_index.get(&pin) {
                                let addrs: Vec<SocketAddr> = endpoints
                                    .iter()
                                    .map(|ep| SocketAddr::V4(SocketAddrV4::new(ep.addr, ep.port)))
                                    .collect();
                                if let Ok(mut t) = table.write() {
                                    /* the event fires per accepted beacon by design
                                     * (table freshness needs it) — but logging at
                                     * cadence rate is spam, so the line prints on
                                     * transition into freshness only */
                                    let already_fresh = t
                                        .get(fp)
                                        .map(|(_, seen)| seen.elapsed() < Duration::from_secs(10))
                                        .unwrap_or(false);
                                    if !already_fresh {
                                        eprintln!(
                                            "presence: {} present at {} candidate(s)",
                                            &fp[..8.min(fp.len())],
                                            addrs.len()
                                        );
                                    }
                                    t.insert(fp.clone(), (addrs, Instant::now()));
                                }
                            }
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(_) => break,
            }
        }

        // liveness transitions by the edge clock
        if last_poll.elapsed() >= Duration::from_millis(500) {
            last_poll = Instant::now();
            let _ = machine.poll(millis());
        }

        /* key-set sync — unconditional across modes. the store is re-read on
         * cadence because provisioning mints through a separate instance
         * mid-process and persist() is atomic; reload is the only coherent
         * view, and at this cadence it costs nothing. connect-mode machines
         * never emit but verify exactly as much — gating this on emission
         * left them pinless, and presence died silently against an empty set */
        if last_sync.elapsed() >= BEACON_INTERVAL {
            last_sync = Instant::now();
            cached_store = PresenceKeyStore::load(store_path.clone()).ok();
            let fps = cached_store
                .as_ref()
                .map(|s| s.fingerprints())
                .unwrap_or_default();
            if fps != pinned_fps {
                // the key set changed — rebuild the machine's pins so trial
                // verification and emission stay in lockstep
                pinned_fps = fps;
                machine = PresenceMachine::new(Default::default()).expect("default config validates");
                pin_index.clear();
                if let Some(s) = &cached_store {
                    for fp in &pinned_fps {
                        if let Some(root) = s.get(fp) {
                            let verify = derive_directional_key(root, fp, &own_fp);
                            let idx = machine.add_pin(PresenceKey::from_bytes(verify));
                            pin_index.insert(idx, fp.clone());
                        }
                    }
                }
            }
        }

        // emission — one keyed beacon per cached pairwise key per cadence
        if emit_port != 0 && last_beacon.elapsed() >= BEACON_INTERVAL {
            last_beacon = Instant::now();
            if let (Some(ip), Some(s)) = (primary_lan_ipv4(), cached_store.as_ref()) {
                let endpoint = PresenceEndpoint { addr: ip, port: emit_port };
                let mut emitted = 0u32;
                for fp in &pinned_fps {
                    if let Some(root) = s.get(fp) {
                        let emit_key = derive_directional_key(root, &own_fp, fp);
                        let mut nonce_bytes = [0u8; 8];
                        if fill_random(&mut nonce_bytes).is_err() {
                            continue;
                        }
                        let nonce = u64::from_be_bytes(nonce_bytes);
                        if let Ok(beacon) = encode_presence(
                            &PresenceKey::from_bytes(emit_key),
                            nonce,
                            &[CAP_TUNNEL_SERVICE],
                            &[endpoint],
                        ) {
                            match socket.send_to(&beacon, group) {
                                Ok(_) => emitted += 1,
                                Err(e) => eprintln!("presence: beacon send failed: {e}"),
                            }
                        }
                    }
                }
                if emitted > 0 && !announced {
                    announced = true;
                    eprintln!(
                        "presence: emitting keyed beacons for {} peer(s) as {}:{}",
                        emitted, ip, emit_port
                    );
                }
            } else if emit_port != 0 && !announced {
                eprintln!("presence: emission idle — lan ipv4: {:?}, keys in store: {}", primary_lan_ipv4(), cached_store.as_ref().map(|s| s.fingerprints().len()).unwrap_or(0));
                announced = true; // once — diagnostics, not spam
            }
        }

        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Resolve a peer's dial address: fresh presence candidates first, the
/// configured endpoint as bootstrap fallback — exactly the degradation the
/// ADR promises before provisioning completes.
pub fn resolve_dial_addr(table: &DiscoveryTable, fingerprint: &str, configured: &str) -> String {
    if let Ok(t) = table.read() {
        if let Some((addrs, seen)) = t.get(fingerprint) {
            if seen.elapsed() < Duration::from_secs(10) {
                if let Some(first) = addrs.first() {
                    eprintln!("presence: dialing {} by discovery (configured: {})", first, configured);
                    return first.to_string();
                }
            }
        }
    }
    configured.to_string()
}

/// Decode check used by tests and by the ingestion drain's noise posture:
/// garbage on the shared group is dropped silently, by design.
#[allow(dead_code)]
pub fn is_vrl1(bytes: &[u8]) -> bool {
    decode_presence(bytes).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provision_frame_roundtrips_the_key() {
        let mut key = [0u8; 32];
        for (i, b) in key.iter_mut().enumerate() {
            *b = i as u8;
        }
        let frame = encode_provision_frame(&key);
        assert_eq!(frame.len(), PROVISION_FRAME_LEN);
        assert_eq!(decode_provision_frame(&frame).unwrap(), key);
    }

    #[test]
    fn provision_frame_rejects_every_mutation() {
        let key = [7u8; 32];
        let frame = encode_provision_frame(&key);
        // truncation and extension both violate the single-datagram invariant
        assert!(decode_provision_frame(&frame[..30]).is_err());
        let mut extended = frame.to_vec();
        extended.push(0);
        assert!(decode_provision_frame(&extended).is_err());
        // magic corruption
        let mut bad = frame;
        bad[0] ^= 1;
        assert!(decode_provision_frame(&bad).is_err());
        // unknown type tag
        let mut bad = frame;
        bad[4] = 0x02;
        assert!(decode_provision_frame(&bad).is_err());
    }

    #[test]
    fn directional_derivation_separates_reflection_at_the_edge() {
        // the edge-level contract the reflection analysis depends on: the two
        // directions differ, and the construction is deterministic from
        // shared knowledge — both sides compute identical keys
        let root = [9u8; 32];
        let forward = derive_directional_key(&root, "fp-a", "fp-b");
        let backward = derive_directional_key(&root, "fp-b", "fp-a");
        assert_ne!(forward, backward);
        assert_eq!(forward, derive_directional_key(&root, "fp-a", "fp-b"));
    }

    #[test]
    fn key_store_adoption_is_first_write_wins() {
        let dir = std::env::temp_dir().join(format!("radcore-presence-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("presence-keys.json");
        let first = [1u8; 32];
        let second = [2u8; 32];
        {
            let mut store = PresenceKeyStore::load(path.clone()).unwrap();
            assert!(store.adopt_if_absent("fp-x", first).unwrap());
            // a retry after a failed session is a no-op when the original landed
            assert!(!store.adopt_if_absent("fp-x", second).unwrap());
        }
        // persistence survives reload, and the first key is the retained one
        let store = PresenceKeyStore::load(path.clone()).unwrap();
        assert_eq!(store.get("fp-x"), Some(&first));
        // minting is stable across reloads too
        let mut store = store;
        let minted = store.get_or_mint("fp-y").unwrap();
        let store = PresenceKeyStore::load(path.clone()).unwrap();
        assert_eq!(store.get("fp-y"), Some(&minted));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn key_store_file_is_written_owner_only() {
        let dir = std::env::temp_dir().join(format!("radcore-presence-perm-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("presence-keys.json");
        let mut store = PresenceKeyStore::load(path.clone()).unwrap();
        store.adopt_if_absent("fp-x", [3u8; 32]).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "symmetric presence keys get private-key custody");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
