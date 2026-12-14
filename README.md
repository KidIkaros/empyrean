# `radtui` — Friendly Radiance Control Center (RX 9060 XT)

Calm Terminal UI and CLI for starting tuned Radiance models, connecting **OMH (`oh-my-hermes`)** locally or from a second workstation over Tailscale / Vallum, converting `.gguf` & Hugging Face checkpoints to `.rad`, and monitoring live GPU/inference metrics.

## Quick Start

```bash
radtui                        # Open interactive TUI (use ↑/↓, Enter, Esc)
radtui service install --fleet && radtui service start
                              # Always-on Paid-API Fleet via systemd --user
radtui https enable           # Expose Tailscale HTTPS (:8443 -> 127.0.0.1:8098)
radtui fleet status           # Inspect resident/standby fleet models & queues
radtui omh qwen38             # Start Qwen 3.8 27B -> open local OMH -> clean stop on exit
radtui doctor                 # Run 9-point health check (drives, VRAM/ports, Tailscale, UFW, OMH)
radtui guide                  # Printable plain-English daily cheat sheet
```

## TUI Navigation (3 Keys Everywhere)

- `↑ / ↓`: Move highlight
- `Enter`: Select, start/stop model, or advance wizard step
- `Esc`: Go back or return Home (`?` opens Quick Guide, `q` quits from Home)

### Screens
1. **Home**: Live GPU VRAM gauge, live Radiance throughput (`tok/s`, KV usage, prefix cache hit rate, draft acceptance, active/waiting queue badges, and stall alerts), and clear next actions.
2. **Start an AI Model**: Recommended tuned presets (`qwen38` ★ Best for OMH, `gemma4` ⚡ Fastest lightweight, `qwen4-df2`, `qwen4`) plus expandable `.rad` containers (`[a]` for context/KV/bind overrides).
3. **Chat with Your Model**: Streaming replies with optional `@json-render/core` visual UI cards (`Ctrl+G` toggle).
4. **Download from Hugging Face**: Search or enter any `org/repo` via your authenticated `hf` CLI (auto-detects attached drives or `$RADIANCE_RAD_DIR`); automatically detects `.rad` vs Hugging Face Safetensors vs `.gguf` and converts non-`.rad` downloads to `.rad` via `rad-convert`.
5. **Convert a Downloaded Model**: Guided 3-step wizard scanning configured and attached model directories with auto-matched recipes and `rad-info` verification.
6. **Share with Another Computer**: One-click switch between `localhost`, `Tailscale`, `LAN`, and `Vallum PQC` pairing; displays OpenAI `/v1`, Anthropic `/v1/messages`, Built-in Web Dashboard `/`, live API self-test (`[t]`), clipboard copy (`[y]`), and Bearer API key toggle (`[k]`, injected safely via `RADIANCE_API_KEY` env).
7. **Speed Scorecard & Logs**: Verified RX 9060 XT benchmark scorecard, live Queue & Cache Health / Stall Alert strip, and `/tmp/rx9060xt-radiance.log` with `[f]` filtering (`All` / `Errors` / `Requests`).

## CLI Commands

| Command | Purpose |
|---|---|
| `radtui` | Launch interactive TUI |
| `radtui start [preset]` | Start Radiance (`--tailnet`, `--lan`, `--localhost`, or interactive picker) |
| `radtui search <query>` | Search Hugging Face models tagged `[RAD]` vs `[AUTO-CONVERT]` |
| `radtui download <repo>` | Pull via `hf` CLI and auto-convert non-`.rad` weights to `.rad` (`--dry-run` supported) |
| `radtui stop [--force]` | Cleanly stop Radiance and free GPU VRAM |
| `radtui status [--json]` | Show PID, model, VRAM, live `/stats`, Fleet state, Tailscale HTTPS, and URLs |
| `radtui models [--json]` | Scan PC & mounted SSDs dynamically for `.rad` containers and convertible models |
| `radtui autotune <model.rad> [--apply]` | Run native `rad-autotune` (`--tune-kernels` for `rad-tune --cold-vram`) and update `fleet.yaml` |
| `radtui fleet [status\|warm\|unload\|reload]` | Manage multi-model Fleet (`on-demand` model load/unload & hot YAML reload) |
| `radtui https [enable\|disable\|status]` | Toggle Tailscale Serve HTTPS proxy on `:8443 -> 127.0.0.1:8098` (keeps `:443` untouched) |
| `radtui watch [--once]` | Stream live GPU VRAM, `/stats` queue/stall alerts, and log tail in terminal |
| `radtui service <action>` | Install/start/stop/status/uninstall user systemd unit (`--fleet` supported) |
| `radtui test` | Live API self-test (`/health`, `/v1/models`, `/stats`, 1-shot TTFT + `tok/s`) |
| `radtui url` | Print OpenAI `/v1`, Anthropic `/v1/messages`, Web UI `/`, and OMH commands |
| `radtui omh [preset]` | Start model if needed, launch local `omh-tui` Hermes, and stop on exit (`--keep-alive` to keep running) |
| `radtui omh-snippet` | Print copyable YAML blocks for local & second-workstation `config.yaml` |
| `radtui proxy start\|stop\|status` | Expose stable `http://radiance.localhost:1355/v1` via `vercel-labs/portless` |
| `radtui doctor [--json]` | Run full diagnostics (`✓ PASS` / `⚠ WARN` / `✗ FAIL` + fix hints) |
| `radtui guide` | Print daily cheat sheet |
| `radtui mcp` | Stdio MCP server (`tui/agent`) for driving a running `radtui` session |

## Install & Portability

Set optional environment overrides if your Radiance checkout or models live outside the auto-discovered paths:

```bash
export RADIANCE_ROOT=/path/to/radiance
export RADIANCE_RAD_DIR=/path/to/radiance-rad
export RADIANCE_MODEL_DIRS=/path/to/hf-and-gguf-models
./install.sh
```

## Notes for OMH & Second Workstations

- **Qwen 3.8 27B (`qwen38`) & `--reasoning medium`:** The `omh-tui` profile defaults to `reasoning_effort: high`, which `qwen3.8-27b-iq3r-s-v4` rejects (HTTP 400). `radtui omh`, `radtui url`, and the TUI Share screen automatically include `--reasoning medium` when serving `qwen38`.
- **Compaction / concurrency hardening:** `qwen38` uses `max-num-seqs: 2`, `checkpoint-slots: 16` (`bf16`), and bounded reasoning budgets (`high -> medium` map, `xhigh` capped at 8192 tokens) so background compaction requests cannot starve foreground turns for minutes.
- **Secrets hygiene:** Setting an API password (`--api-key` or `[k]` in Share) uses Radiance's `api-key-env: RADIANCE_API_KEY` instead of writing secrets into `/tmp/rx9060xt-radiance-active.yaml`.
- **Tailscale firewall:** If a remote workstation cannot reach port `8098`, allow it on the Tailscale interface:
  ```bash
  sudo ufw allow in on tailscale0 to any port 8098 proto tcp
  ```
- **Optional native ELF binary (`scriptc`):** Compiling a standalone binary requires `clang`:
  ```bash
  sudo apt install -y clang && npm run build:native
  ```
