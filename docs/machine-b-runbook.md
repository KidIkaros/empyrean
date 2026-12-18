# Machine B runbook — joining the vallum mesh

Everything below runs on **machine B** (the laptop) unless marked **[A]**
(machine A, the fleet box). Machine A is `192.168.1.200`; the tunnel listens
on UDP **9443** and bridges to the fleet at `127.0.0.1:8098`.

Prerequisites: B is an x86_64 Linux machine on the same LAN, with network
reachability to A. Nothing else — the radcore binary is near-static.

## 1. Get radcore onto B

Easiest — copy the prebuilt binary from A:

```bash
scp mo@192.168.1.200:.gemini/antigravity/scratch/radiance-tui/radcore/target/release/radcore ~/.local/bin/radcore
chmod +x ~/.local/bin/radcore
```

(Or build from source: clone the radiance-tui repo, `cargo build --release --manifest-path radcore/Cargo.toml`.)

## 2. Create B's identity

```bash
radcore tunnel status
```

First run generates `~/.config/radtui/vallum-identity.json` (0600 — the seed
is B's private identity, never copy it anywhere) and prints B's public line:

```
Identity : vallum1:0007:<very long hex>
```

That whole `vallum1:...` line is B's **public** pin. It is a public key —
integrity matters, secrecy does not. Copy-paste over ssh is a sound channel.

## 3. Authorize B on A   [A]

```bash
radcore tunnel allow "<B's full vallum1: line>"
```

## 4. Connect from B

First grab A's public pin — on A, `radcore tunnel status` prints it, or:

```bash
ssh mo@192.168.1.200 "radcore tunnel status" | grep -oE 'vallum1:0007:[a-f0-9]+' | head -1
```

Then on B:

```bash
radcore tunnel connect 192.168.1.200:9443 --peer-pin "<A's vallum1: line>" --listen 127.0.0.1:8098
```

This runs in the foreground — leave it in a tmux/terminal for the first test.
A local proxy now listens on B's `127.0.0.1:8098`, forwarding through the
PQ-encrypted tunnel to A's fleet.

## 5. Verify

```bash
curl http://127.0.0.1:8098/v1/models
```

If the fleet has `loopback-keyless: true` (it does today), no bearer key is
needed yet — tunneled connections arrive at the fleet as loopback. Once the
keyring migration lands (loopback-keyless OFF), pass `-H "Authorization:
Bearer <service key>"` — that's step 2 of the mesh program, not this runbook.

Negative check: if you mistype the peer pin, the handshake never completes
and curl hangs/dies with connection reset — cryptokey admission failing
closed is the correct behavior, not a network fault.

## 6. Steady state — a user service on B

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/radcore-tunnel.service <<UNIT
[Unit]
Description=radcore vallum tunnel to the radiance fleet
After=network-online.target

[Service]
Type=simple
ExecStart=%h/.local/bin/radcore tunnel connect 192.168.1.200:9443 --peer-pin "<A's vallum1: line>" --listen 127.0.0.1:8098
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now radcore-tunnel.service
```

(Yes — the pin in the unit file is fine; it is a public key.)

## Firewall — the first-connect trap

If the tunnel connects but traffic never flows, the most likely cause on a
fresh machine A is a host firewall dropping inbound 9443. Machine-A-to-itself
tests pass even then (loopback bypasses the input chain), so only a real
two-machine test detects it. On machines running ufw:

```bash
sudo ufw allow 9443/tcp comment 'vallum tunnel'
```

The port is network-facing by design — cryptokey admission means unauthorized
peers cannot even complete the handshake (verified cross-machine 2026-12-18).

## Notes

- CPace pairing / 3-word phrases are **not needed** here — that ceremony is
  zero-trust introduction for strangers. You own both machines; manual pin
  copy over ssh is cryptographically sound because pins are public.
- Rebooting A is safe: `radcore-tunnel.service` on A (already installed)
  restarts the responder; B's connector retries.
- UDP 9443 must reach A. Same LAN: nothing to do. Across a router with
  default allow-out/established-back behavior it also just works.
