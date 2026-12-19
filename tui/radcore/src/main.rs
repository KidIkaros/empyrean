mod gpu;
mod network;
mod presence;
mod radiance;
mod scanner;
mod tunnel;

use std::env;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use clap::{Parser, Subcommand};
use serde::Serialize;

#[derive(Parser)]
#[command(
    name = "empyrean-mesh",
    version,
    about = "Rust core for Radiance RX 9060 XT + Vallum PQC tunnel"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Collect one-shot GPU, Radiance Fleet, LAN, Firewall, and Tailscale telemetry snapshot
    Telemetry {
        #[arg(long, default_value_t = 8098)]
        port: u16,
        #[arg(long)]
        api_key: Option<String>,
        #[arg(long)]
        passive: bool,
        #[arg(long)]
        json: bool,
    },
    /// Stream 1-line JSON telemetry snapshots continuously for radtui
    Watch {
        #[arg(long, default_value_t = 8098)]
        port: u16,
        #[arg(long, default_value_t = 1200)]
        interval_ms: u64,
        #[arg(long)]
        api_key: Option<String>,
        #[arg(long)]
        passive: bool,
    },
    /// Deduplicated scan of PC + attached SSDs for .rad containers, recipes, and HF/GGUF sources
    Scan {
        #[arg(long)]
        recipes_dir: Option<PathBuf>,
        #[arg(long = "root")]
        extra_roots: Vec<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Run rad-convert --plan-only pre-flight check on a model source
    Preflight {
        source: String,
        #[arg(long)]
        recipe: Option<String>,
        #[arg(long, default_value_t = 65536)]
        max_ctx: u64,
        #[arg(long = "set")]
        set_flags: Vec<String>,
        #[arg(long = "quant")]
        quant_flags: Vec<String>,
        #[arg(long)]
        rad_convert_bin: Option<PathBuf>,
        #[arg(long)]
        radiance_home: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Manage post-quantum Vallum (0x0007) encrypted reverse-proxy tunnel
    Tunnel {
        #[command(subcommand)]
        sub: TunnelCommands,
    },
}

#[derive(Subcommand)]
enum TunnelCommands {
    /// Show Vallum PQC identity public line, authorized peer count, and running tunnel status
    Status {
        #[arg(long)]
        json: bool,
        /// Print only the machine-readable vallum1: public line (for scripts/pin exchange)
        #[arg(long)]
        pin: bool,
    },
    /// Authorize a remote peer's vallum1:... public identity line
    Allow { public_line: String },
    /// Print the SHA3-256 pin fingerprint of this host and every authorized peer —
    /// the values the fleet's /admin/pins registration takes
    PinFingerprints,
    /// Start Vallum PQC responder proxy (defaults: 0.0.0.0:8498 -> 127.0.0.1:8098)
    Serve {
        #[arg(long, default_value = "0.0.0.0:8498")]
        listen: String,
        #[arg(long, default_value = "127.0.0.1:8098")]
        target: String,
        #[arg(long = "allow-pin")]
        allow_pins: Vec<String>,
        /// ADR-0076: attest each peer's pin to the target with the VALLUM-ATTEST prelude —
        /// the target must be a mesh ingress (radiance --mesh-port), never a plain HTTP port
        #[arg(long)]
        mesh_attest: bool,
    },
    /// Connect local HTTP endpoint to a remote empyrean-mesh Vallum PQC tunnel
    Connect {
        remote_addr: String,
        #[arg(long)]
        peer_pin: String,
        #[arg(long, default_value = "127.0.0.1:8098")]
        listen: String,
    },
    /// Stop background empyrean-mesh Vallum tunnel process
    Stop,
}

#[derive(Serialize)]
struct TelemetryPayload {
    timestamp_ms: u128,
    gpu: gpu::GpuMetrics,
    radiance: radiance::RadianceProbe,
    network: network::NetworkStatus,
    tunnel: tunnel::TunnelStatus,
}

fn resolve_radiance_paths(
    recipes_dir: Option<PathBuf>,
    rad_convert_bin: Option<PathBuf>,
    radiance_home: Option<PathBuf>,
) -> (PathBuf, PathBuf, PathBuf) {
    let rad_root = env::var("RADIANCE_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            env::current_exe()
                .ok()
                .and_then(|p| std::fs::canonicalize(p).ok())
                .and_then(|exe| {
                    exe.ancestors().find_map(|anc| {
                        let cand = anc.join("radiance");
                        cand.join("data").join("recipes").exists().then_some(cand)
                    })
                })
                .unwrap_or_else(|| PathBuf::from("../radiance"))
        });

    let r_dir = recipes_dir.unwrap_or_else(|| rad_root.join("data").join("recipes"));
    let bin =
        rad_convert_bin.unwrap_or_else(|| rad_root.join("build").join("bin").join("rad-convert"));
    let home = radiance_home.unwrap_or_else(|| {
        env::var("RADIANCE_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| rad_root.join("build").join("radiance_home"))
    });
    (r_dir, bin, home)
}

async fn gather_telemetry(
    port: u16,
    api_key: Option<&str>,
    probe_health: bool,
    probe_api: bool,
) -> TelemetryPayload {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let gpu_metrics = gpu::read_gpu_metrics();
    let (rad, net) = tokio::join!(
        radiance::probe_radiance(port, api_key, probe_health, probe_api),
        network::collect_network_status(port),
    );
    let tun = tunnel::get_tunnel_status()
        .map(|s| s.status)
        .unwrap_or_else(|_| tunnel::TunnelStatus {
            suite: "0x0007".into(),
            identity_path: String::new(),
            public_line: String::new(),
            peers_file: String::new(),
            authorized_peer_count: 0,
            running: false,
            active_mode: String::new(),
            listen_addr: String::new(),
            target_addr: String::new(),
            pid: None,
            sessions_total: 0,
            sessions_active: 0,
            last_session_unix: 0,
            last_attested_pin: String::new(),
        });
    TelemetryPayload {
        timestamp_ms: ts,
        gpu: gpu_metrics,
        radiance: rad,
        network: net,
        tunnel: tun,
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Commands::Telemetry {
            port,
            api_key,
            passive,
            json,
        } => {
            let payload = gather_telemetry(port, api_key.as_deref(), !passive, !passive).await;
            if json {
                println!("{}", serde_json::to_string_pretty(&payload)?);
            } else {
                println!(
                    "VRAM {:.2}/{:.2} GB | Server {} | LAN {} | TS {}",
                    payload.gpu.vram_used_bytes as f64 / (1024.0 * 1024.0 * 1024.0),
                    payload.gpu.vram_total_bytes as f64 / (1024.0 * 1024.0 * 1024.0),
                    if payload.radiance.api_ready {
                        &payload.radiance.loaded_model_id
                    } else {
                        "stopped"
                    },
                    payload.network.lan_ip,
                    if payload.network.tailscale_online {
                        &payload.network.tailscale_ip
                    } else {
                        "offline"
                    }
                );
            }
        }
        Commands::Watch {
            port,
            interval_ms,
            api_key,
            passive,
        } => {
            let period = Duration::from_millis(interval_ms.clamp(400, 10_000));
            let mut auth_failures = 0u32;
            let mut next_api_probe_at = Instant::now();
            loop {
                let probe_api = !passive && Instant::now() >= next_api_probe_at;
                let mut payload = gather_telemetry(port, api_key.as_deref(), !passive, probe_api).await;
                if probe_api {
                    if payload.radiance.auth_required {
                        auth_failures = auth_failures.saturating_add(1);
                        next_api_probe_at = Instant::now()
                            + Duration::from_millis(radiance::telemetry_auth_backoff_ms(
                                auth_failures,
                            ));
                    } else {
                        auth_failures = 0;
                        next_api_probe_at = Instant::now();
                    }
                } else if auth_failures > 0 {
                    payload.radiance.auth_required = true;
                }
                println!("{}", serde_json::to_string(&payload)?);
                tokio::time::sleep(period).await;
            }
        }
        Commands::Scan {
            recipes_dir,
            extra_roots,
            json,
        } => {
            let (rdir, _, _) = resolve_radiance_paths(recipes_dir, None, None);
            let res = scanner::scan_workspace(&rdir, &extra_roots);
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                let compat_n = res.convert_sources.iter().filter(|s| s.compatible).count();
                let incompat_n = res.convert_sources.len() - compat_n;
                println!(
                    "{} .rad file(s), {} recipe(s), {} ready convert source(s) ({} incompatible)",
                    res.rad_files.len(),
                    res.recipes.len(),
                    compat_n,
                    incompat_n
                );
            }
        }
        Commands::Preflight {
            source,
            recipe,
            max_ctx,
            set_flags,
            quant_flags,
            rad_convert_bin,
            radiance_home,
            json,
        } => {
            let (_, bin, home) = resolve_radiance_paths(None, rad_convert_bin, radiance_home);
            let res = radiance::run_preflight(
                &bin,
                &home,
                &source,
                recipe.as_deref(),
                max_ctx,
                &set_flags,
                &quant_flags,
            );
            if json {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else if res.ok {
                println!("PASS: {}", res.summary);
            } else {
                eprintln!("FAIL: {}", res.error);
                std::process::exit(1);
            }
        }
        Commands::Tunnel { sub } => match sub {
            TunnelCommands::Status { json, pin } => {
                let st = tunnel::get_tunnel_status()?;
                if pin {
                    println!("{}", st.status.public_line);
                } else if json {
                    println!("{}", serde_json::to_string_pretty(&st)?);
                } else {
                    println!("Suite            : {}", st.status.suite);
                    println!("Identity         : {}", st.status.public_line);
                    println!("Authorized peers : {}", st.status.authorized_peer_count);
                    println!(
                        "Tunnel           : {}",
                        if st.status.running {
                            format!(
                                "RUNNING ({} {} -> {}, PID {})",
                                st.status.active_mode,
                                st.status.listen_addr,
                                st.status.target_addr,
                                st.status.pid.unwrap_or(0)
                            )
                        } else {
                            "STOPPED".into()
                        }
                    );
                }
            }
            TunnelCommands::PinFingerprints => {
                let out = tunnel::cmd_pin_fingerprints()?;
                print!("{out}");
            }
            TunnelCommands::Allow { public_line } => {
                let cnt = tunnel::allow_peer_pin(&public_line)?;
                println!("Authorized peer pin saved ({cnt} peer(s) total).");
                println!("Running tunnel servers pick up new pins automatically within ~2 seconds.");
            }
            TunnelCommands::Serve {
                listen,
                target,
                allow_pins,
                mesh_attest,
            } => {
                tunnel::cmd_tunnel_serve(&listen, &target, &allow_pins, mesh_attest).await?;
            }
            TunnelCommands::Connect {
                remote_addr,
                peer_pin,
                listen,
            } => {
                tunnel::cmd_tunnel_connect(&remote_addr, &peer_pin, &listen).await?;
            }
            TunnelCommands::Stop => {
                let stopped = tunnel::stop_tunnel()?;
                println!(
                    "{}",
                    if stopped {
                        "Stopped Vallum tunnel."
                    } else {
                        "No active Vallum tunnel running."
                    }
                );
            }
        },
    }
    Ok(())
}
