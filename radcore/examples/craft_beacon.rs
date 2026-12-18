//! test harness helper: craft a valid keyed VRL1 beacon for injection experiments
use vallum_reach::presence::{derive_directional_key, encode_presence, PresenceEndpoint, PresenceKey};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    // craft_beacon <hexroot> <emitter-fp> <peer-fp> <nonce> <ipv4> <port>
    let key_bytes = hex::decode(&args[1]).expect("hexroot");
    let mut root = [0u8; 32];
    root.copy_from_slice(&key_bytes);
    let key = derive_directional_key(&root, &args[2], &args[3]);
    let nonce: u64 = args[4].parse().unwrap();
    let ip: std::net::Ipv4Addr = args[5].parse().unwrap();
    let port: u16 = args[6].parse().unwrap();
    let ep = PresenceEndpoint { addr: ip, port };
    let beacon = encode_presence(&PresenceKey::from_bytes(key), nonce, &[1], &[ep]).unwrap();
    println!("{}", hex::encode(beacon));
}
