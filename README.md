# `radtui` — Radiance v2 Control Center & PQC Tunnel (RX 9060 XT)

Multi-language Terminal Control Center and CLI combining a **Rust native core (`radcore`)** with **`vercel-labs/tui`**, **`@json-render/tui`**, **`portless`**, **`vercel-labs/skills`**, and **`KidIkaros/vallum-protocol`** (`0x0007` post-quantum encrypted transport) for operating **Radiance** and **OMH (`oh-my-hermes`)** cleanly on single or multi-workstation setups.

## Architecture

- **`radcore/` (Rust)**:
  - Native sysfs GPU telemetry (`VRAM`, `gpu_busy_percent`, `temp_c`, `power_watts`) + streaming NDJSON `radcore watch`
  - Deduplicated multi-drive `.rad`, recipe, Hugging Face Safetensors, and `.gguf` scanner + `rad-convert --plan-only` preflight
  - LAN / UFW / Tailscale discovery (`http://<lanIp>:8098/v1`, never exposing `0.0.0.0`)
  - Embedded post-quantum reverse-proxy tunnel (`vallum-protocol` + `vallum-tokio`, Suite `0x0007`: `decaf448 + sntrup761 + HQC-128`)
- **`src/` (TypeScript + `vercel-labs/tui@0.5.2` + `@json-render/tui@0.24.0`)**:
  - **5-Tab Workspace Shell** (`Tabs`), **`Ctrl+K` fuzzy Command Palette** (`createFilter` + `drawMatches`), context-aware **`?` Keymap Guide** (`createKeymap` + `drawHelp`), live `@json-render/tui` `Meter` + `Sparkline` GPU telemetry, and `Table` benchmark scorecard.
- **`skills/radiance-rx9060xt/SKILL.md` (`vercel-labs/skills`)**:
  - Agent skill manifest installable via `npx skills add`.

## Quick Start

```bash
radtui                        # Open 5-Tab Workspace (1-5 Tabs, Ctrl+K Palette, ? Keymap Help)
radtui start qwen38 --lan     # Start Qwen 3.8 27B with native auto-switch & idle VRAM unload
radtui tunnel status          # Inspect native Vallum 0x0007 pin & peer ACL
radtui tunnel serve --daemon  # Expose local Radiance over PQC encrypted tunnel (:9443)
radtui fleet status           # Inspect loaded/standby models & live queues
radtui omh qwen38             # Start Qwen 3.8 27B -> open local OMH -> clean stop on exit
radtui doctor                 # Diagnostics: radcore, drives, VRAM/ports, UFW, Tailscale, Vallum PQC
```

## 5-Tab Workspace & Keys

- **`Ctrl+K`**: Fuzzy Command Palette (jump to any tab, start Qwen 3.8 / Gemma 4, unload VRAM, change LAN/Tailnet/Localhost bind, toggle Vallum PQC Tunnel, copy remote OMH command, test API, rescan drives)
- **`1`–`5`**: Switch between tabs directly (`Alt+1`..`Alt+5` when inside Chat)
- **`?`**: Context-aware Keymap & Quick Guide (`Esc` goes back cleanly)

### Tabs
1. **`[1] Models`**: Auto-discovered `.rad` models across PC & attached drives, live `@json-render/tui` VRAM `Meter` + `Sparkline` telemetry, native hot-swap / idle VRAM unload (`[u]`, `[t]`, `[a]`), `/` filter, and `[r]` rescan.
2. **`[2] Share & Tunnel`**: Clear 4-mode access picker (`Home LAN`, `Vallum PQC Tunnel 0x0007`, `Tailscale Tailnet`, `This Computer Only`), exact UFW rule for LAN/Tailscale, interactive `[v]` PQC Server start/stop & `[p]` Peer Pin allowlist, `[t]` API self-test, `[y]` copy OMH command, and `[k]` API password toggle.
3. **`[3] Chat`**: Streaming chat playground with optional `@json-render/core` visual UI cards (`Ctrl+G`).
4. **`[4] Hub & Convert`**: Opens directly into an **`AlexsJones/llmfit`-style hardware-scored Explorer** (`Score`, `Fit`, `Mode` `GPU`/`MoE`/`Hybrid`, `VRAM+RAM`, `est tok/s`, `[a]` Auto-Tuned vs Untuned Raw lift, `[t]` run `rad-autotune --apply`, `[f]` Fit filter, `[s]` Sort, `[c]` Source filter, `[x]` Context sweep, `[/]` Search HF, `[p]` `radcore` conversion preflight, and live `rad-convert` command preview for 35+ official `StillDeadcode/radiance` Hugging Face repos + all local `.hf`/`.gguf` drive scans). Press `[m]` to step into the classic 3-step Local Convert or HF Hub download wizards.
5. **`[5] Monitor & Logs`**: Live GPU `drawMeter` + `drawSparkline`, Queue & Cache Health / Stall Alert box, native `Table` RX 9060 XT benchmark scorecard, and `[f]` filtered server log viewer.

## CLI Commands

| Command | Purpose |
|---|---|
| `radtui` | Launch 5-Tab Workspace TUI |
| `radtui start [preset]` | Start Radiance (`--tailnet`, `--lan`, `--localhost`, or interactive picker) |
| `radtui fit [--perfect\|--source rad\|--raw\|--json]` | Hardware-score 35+ official Radiance HF repos & local checkpoints (`llmfit`-style) |
| `radtui tunnel status\|allow\|serve\|connect\|stop` | Manage native `radcore` Vallum `0x0007` post-quantum tunnel |
| `radtui search <query>` | Search Hugging Face models tagged `[RAD]` vs `[AUTO-CONVERT]` |
| `radtui download <repo>` | Pull via `hf` CLI and auto-convert non-`.rad` weights to `.rad` (`--dry-run` supported) |
| `radtui stop [--force]` | Cleanly stop Radiance and free GPU VRAM |
| `radtui status [--json]` | Show PID, model, VRAM, GPU busy/temp/power, live `/stats`, Fleet, Vallum PQC, and URLs |
| `radtui models [--json]` | Scan PC & mounted SSDs dynamically for `.rad` containers and convertible models |
| `radtui autotune <model.rad> [--apply]` | Run native `rad-autotune` and update `fleet.yaml` |
| `radtui fleet [status\|warm\|unload\|reload]` | Manage multi-model Fleet (`on-demand` model load/unload & hot YAML reload) |
| `radtui https [enable\|disable\|status]` | Toggle Tailscale Serve HTTPS proxy on `:8443 -> 127.0.0.1:8098` |
| `radtui watch [--once]` | Stream live GPU telemetry, `/stats` queue/stalls, and log tail |
| `radtui service <action>` | Install/start/stop/status/uninstall user systemd unit (`--fleet` supported) |
| `radtui test` | Live API self-test (`/health`, `/v1/models`, `/stats`, 1-shot TTFT + `tok/s`) |
| `radtui url` / `radtui omh-snippet` | Print OpenAI `/v1`, Anthropic `/v1/messages`, and clean OMH commands/YAML |
| `radtui omh [preset]` | Start model if needed, launch local OMH, stop on exit (`--keep-alive` supported) |
| `radtui proxy start\|stop\|status` | Expose `http://radiance.localhost:1355/v1` via `vercel-labs/portless` |
| `radtui doctor [--json]` | Run diagnostics (`radcore`, drives, VRAM/ports, UFW, Tailscale, Vallum PQC, OMH) |
| `radtui mcp` | Stdio MCP server (`tui/agent`) for driving a live `radtui` session |

## Build & Test

```bash
# Build native Rust core (embeds Vallum 0x0007 + telemetry + scanner)
cargo build --release --manifest-path radcore/Cargo.toml
ln -sf "$(pwd)/radcore/target/release/radcore" ~/.local/bin/radcore

# Run Rust & TypeScript test suites
cargo test --manifest-path radcore/Cargo.toml
npm test
```

## Notes for OMH & Second Workstations

- **Qwen 3.8 27B (`qwen38`) & `--reasoning medium`:** The `omh-tui` profile defaults to `reasoning_effort: high`, which `qwen3.8-27b-iq3r-s-v4` rejects (HTTP 400). `radtui omh`, `radtui url`, and Tab `[2] Share & Tunnel` automatically include `--reasoning medium` when serving `qwen38`.
- **LAN Firewall:** Allow only your local subnet if a second workstation times out connecting directly on LAN:
  ```bash
  sudo ufw allow from 192.168.1.0/24 to any port 8098 proto tcp
  ```
- **Secrets hygiene:** Setting an API password (`--api-key` or `[k]` in Share) uses `api-key-env: RADIANCE_API_KEY` instead of writing secrets into `/tmp/rx9060xt-radiance-active.yaml`.
