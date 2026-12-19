---
name: radiance-rx9060xt
description: Control Radiance inference on AMD Radeon RX 9060 XT (16 GB VRAM), use native multi-model hot-swap and idle VRAM unloading, expose LAN or post-quantum Vallum 0x0007 tunnels, convert checkpoints to .rad, and connect oh-my-hermes (omh).
---

# Radiance RX 9060 XT Control (`radtui` + `radcore`)

Use `radtui` (TypeScript/`vercel-labs/tui` + `@json-render/tui` UI) backed by `radcore` (native Rust telemetry, drive scanner, preflight, and post-quantum `vallum-protocol` `0x0007` tunnel) to operate Radiance reliably on 16 GB AMD RDNA4 GPUs.

## Quick Verification

```bash
radtui status --json      # Server state, VRAM, GPU load/temp/power, LAN & Vallum PQC status
radtui models --json      # Scan local disks & attached SSDs for .rad and convertible HF/GGUF models
radtui tunnel status      # Show Vallum 0x0007 identity pin (decaf448 + sntrup761 + HQC-128) & peers
radtui doctor             # Validate radcore, drives, VRAM/ports, UFW, Tailscale, Vallum PQC, OMH
```

## Serving Models & Native Hot-Swap

1. **Start recommended daily driver (`qwen38` — Qwen 3.8 27B + DFlash2, 64K ctx):**
   Starting any registered model launches Radiance with native on-demand scheduling, hot-swap, and idle VRAM unloading automatically:
   ```bash
   radtui start qwen38 --lan
   ```
2. **Manage loaded/standby models & hot-reload (`fleet.yaml`):**
   ```bash
   radtui fleet status
   radtui fleet warm qwen38
   radtui fleet unload qwen38
   ```
3. **Auto-tune a discovered `.rad` container into `fleet.yaml`:**
   ```bash
   radtui autotune /path/to/model.rad --apply
   ```

## Second Workstation Sharing

### Home LAN (Lowest Latency)
```bash
radtui start qwen38 --lan
sudo ufw allow from 192.168.1.0/24 to any port 8098 proto tcp
radtui url
```
Always configure remote clients (including `omh`) with `http://<LAN_IP>:8098/v1` — never `0.0.0.0`.

### Vallum Post-Quantum Encrypted Tunnel (`0x0007`)
Native Rust reverse-proxy tunnel (`decaf448 + sntrup761 + HQC-128`) embedded in `radcore`:

```bash
# On host: inspect identity pin and start encrypted tunnel
radtui tunnel status
radtui tunnel allow "<CLIENT_PUBLIC_PIN>"
radtui tunnel serve --listen 0.0.0.0:9443 --target 127.0.0.1:8098 --daemon

# On second workstation: forward local port -> remote host over Vallum PQC
radtui tunnel connect <HOST_IP>:9443 --peer "<HOST_PUBLIC_PIN>" --listen 127.0.0.1:8098
```

## Hardware Fit, Hugging Face Hub & `.rad` Conversion

- `radtui fit` (`radtui fit --source rad --perfect` / `--json`) — score 35+ official Radiance HF repos + local drive scans against your GPU VRAM & RAM (`llmfit`-style 4D Fit/Speed/Quality/Context ranking + exact `rad-convert` commands).
- `radtui search "qwen4"` — inspect Hugging Face repos tagged `[RAD]` vs `[AUTO-CONVERT]`.
- `radtui download org/repo --dry-run` — preview format detection, recipe selection, and `rad-convert --plan-only` output.
- In Tab `[4] Hub & Convert`, use `[f]` Fit, `[s]` Sort, `[c]` Source, `[x]` Context, `[/]` HF Search, `[p]` Preflight, and `[m]` to enter the step-by-step Local Convert or HF wizards.

## `oh-my-hermes` (`omh`) Integration

```bash
radtui omh qwen38                  # Start server, run OMH with --reasoning medium, stop on exit
radtui omh-snippet                 # Generate OpenAI-compatible config.yaml snippets (no secrets in YAML)
```
