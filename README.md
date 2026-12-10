# Rocket

> Rocket was previously called vmctl. The `vmctl` command and `bin/vmctl.js` still work: they run the same code as `rocket` and `bin/rocket.js`. The data folder keeps its old name (`vmctl`), so existing VMs keep working. Environment variables keep their `VMCTL_` prefix.

Create small Linux VMs with Docker from one command. Works on **Windows, Linux and macOS**, x86_64 and arm64 hosts.
Zero npm dependencies: it runs on Node 18+ and drives QEMU.

The interface is deliberately flat: a CLI that prints JSON, plus a local HTTP API with the same operations.
See [AGENTS.md](AGENTS.md) for the exact command set agents should use.

## Install

1. Install **Node.js 18+** and **QEMU**:
   - Windows: install QEMU from qemu.org (or `winget install SoftwareFreedomConservancy.QEMU`), then enable
     "Windows Hypervisor Platform" for fast VMs.
   - macOS: `brew install qemu`
   - Debian/Ubuntu: `sudo apt install qemu-system-x86 qemu-system-arm qemu-utils openssh-client ovmf qemu-efi-aarch64`
   - Fedora: `sudo dnf install qemu-system-x86 qemu-system-aarch64 qemu-img openssh-clients edk2-aarch64`
2. Check the machine:
   ```
   node bin/rocket.js doctor
   ```
   Add `bin` to your PATH, or call it as `node /path/to/rocket/bin/rocket.js`.

## Use

```
rocket serve                              # terminal 1: keep running
rocket create build1                      # terminal 2
rocket wait build1
rocket exec build1 -- docker run --rm hello-world
rocket rm build1
```

## Profiles

| Profile | Contents |
| --- | --- |
| `docker` (default) | Alpine Linux, Docker, git, curl, bash |
| `android` | `docker` plus JDK 17 for headless builds |
| `desktop` | Ubuntu 24.04 with a real X11 desktop (Xorg, openbox, AT-SPI), Docker, and [CUA Driver](https://cua.ai/docs/cua-driver/quickstart) so agents can operate real GUI apps. Use `rocket gui <name> tools` and `rocket gui <name> call <tool> '<json>'`. |
| `box` | Alpine with sshd and sudo, a small GUI (Xorg, openbox, tint2 taskbar, xterm) and Chromium. No Docker. Defaults to 2 vCPU, 2 GB RAM, 5 GB disk. Live screen works in the app. Up to 10 can run per host; see [Boxes](#boxes). |

## Boxes

A box is a lightweight machine for browsing, small GUI work and headless jobs: `rocket create b1 --profile box`.
It is still a full QEMU VM with its own kernel. It runs Alpine with no Docker, a small X session, and Chromium, so it is much smaller than the `desktop` profile.

- The GUI: openbox with a tint2 taskbar (terminal, Chromium launchers), the same two apps on the taskbar only (the desktop shows the wallpaper), and a screen stream that the app shows as Live screen.
- Defaults: 2 vCPU, 2 GB RAM, 5 GB disk (copy-on-write overlay on the shared Alpine base).
- `rocket start` (and `create` without `--no-start`) refuses to start a box when the host is full. Two limits apply:
  - At most 10 running boxes per host (`VMCTL_BOX_MAX`).
  - A memory budget. Each running box counts its guest RAM plus 64 MB of QEMU overhead. The budget defaults to 80% of host RAM (`VMCTL_BOX_BUDGET_MB` overrides it).
- Ready means sshd is up and the GUI services are started. `wait` does not check Docker for boxes.

Trade-off: boxes save RAM and disk compared with the `docker` profile, but they are not containers. Each one has its own kernel, so
isolation stays strong, but each still costs more memory than a container would. Ten boxes at the 2 GB default need about 20.6 GB
of host RAM (10 × (2048 + 64) MB), so the host needs to have that much free, or lower `VMCTL_BOX_MAX` / `VMCTL_BOX_BUDGET_MB`.
The budget is an estimate and is not measured.

Android Studio itself is not included. It is a roughly 1 GB GUI application and needs a desktop environment,
which a small headless VM cannot provide.

## How it works

- Base image: pinned Alpine 3.21.7 cloud image for the host architecture, downloaded once and SHA-512 checked.
- Each VM is a copy-on-write qcow2 overlay on that base, so creating one is fast and cheap.
- Provisioning uses cloud-init NoCloud. The guest fetches its seed from the daemon at `10.0.2.2`, which is the
  host from inside QEMU user-mode networking. No ISO tooling is needed, so it behaves the same on every OS.
- Control: QMP over TCP for power management (works on Windows, where unix sockets are unavailable).
- Access: per-VM ed25519 key; `exec` and `wait` use the system OpenSSH client.

## Platform differences (all handled in `src/platform.js`)

| | Data directory | Accelerator | Firmware |
| --- | --- | --- | --- |
| Windows | `%LOCALAPPDATA%\vmctl` | WHPX | not needed on x86_64 |
| Linux | `~/.local/share/vmctl` | KVM if `/dev/kvm` is usable | `/usr/share/AAVMF` or `qemu-efi-aarch64` (arm64 guests) |
| macOS | `~/Library/Application Support/vmctl` | HVF | Homebrew QEMU share directory (arm64 guests) |

Environment overrides: `VMCTL_HOME`, `VMCTL_QEMU_DIR`, `VMCTL_ACCEL` (`whpx|kvm|hvf|tcg`), `VMCTL_UEFI`, `VMCTL_PORT`.

## Security notes

- The API binds to `127.0.0.1` only and requires a bearer token stored in the data directory.
- The seed endpoint (`/seed/...`) has no token, because the guest cannot hold one. It returns only the VM's public key
  and cloud-init settings, and it is reachable only from the host loopback.
- Guests use key-only ssh as user `alpine` (passwordless sudo, `docker` group) and have outbound internet access
  through QEMU's NAT. Treat VMs as untrusted sandboxes.

## Tests

```
npm test
```

## Limits

- Base image is x86_64 BIOS or aarch64 UEFI; other host architectures are not supported.
- `wait` needs a first boot that reaches the network. Behind a proxy, set the proxy in the image or use a mirror.
- Emulated (`tcg`) VMs are much slower. The fallback is automatic when acceleration fails.
