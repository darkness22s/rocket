# Rocket for agents

Create a small Linux VM with Docker, run commands in it, delete it. Every command prints JSON.

## Setup (once per machine)

```
rocket doctor          # must print "ok": true
rocket serve           # keep this running in its own terminal / service
```

## Core loop

```
rocket create build1                       # profile docker, 2 CPU, 2 GB RAM, 20 GB disk
rocket wait build1 --timeout 900           # blocks until docker info succeeds in the VM
rocket exec build1 -- docker run --rm hello-world
rocket exec build1 -- "cd /work && git clone ... && make"
rocket stop build1
rocket rm build1
```

## Commands

| Command | Does |
| --- | --- |
| `rocket create <name> [--profile docker\|android\|box] [--cpus N] [--memory MB] [--disk GB] [--no-start]` | Creates and starts a VM. Name: 2-31 chars, lowercase letters/digits/dashes, starts with a letter. `box` defaults to 2 CPU, 2 GB, 5 GB, no Docker, and a small GUI with Chromium. |
| `rocket list` | All VMs and whether each is running. |
| `rocket info <name>` | One VM, including its ssh command. |
| `rocket start <name>` / `rocket stop <name>` | Power on / clean ACPI shutdown (kills after 60 s). |
| `rocket wait <name> [--timeout 600]` | Waits until Docker is ready. Do this after `create`. |
| `rocket exec <name> -- <cmd>` | Runs a shell command as user `alpine` (in the `docker` group, passwordless `sudo`). Returns `{exitCode, stdout, stderr}`. |
| `rocket cp <local-file> <name>:<remote-path>` | Copies a host file into a running VM over ssh. Returns `remotePath`, the path it wrote. A remote path ending in `/` gets the file name added. |
| `rocket rm <name>` | Stops and deletes the VM and its disk. Irreversible. |

Exit code is non-zero and stdout is empty on errors; the message is in stderr as `{"error": "..."}`.

## Desktop VMs: real GUI control with CUA Driver

`--profile desktop` boots Ubuntu 24.04 with a real X11 display (`:0`), an AT-SPI accessibility bus, openbox,
an xterm, Docker, and [CUA Driver](https://cua.ai/docs/cua-driver/quickstart) (MIT). Use it when a task needs
to see and operate graphical apps. Use `docker` or `android` for headless work.

```
rocket create desk1 --profile desktop          # 4 GB RAM, 25 GB disk by default
rocket wait desk1 --timeout 1800               # first boot takes ~10 min (apt + CUA install)
rocket gui desk1 tools                         # list CUA Driver tools
rocket gui desk1 call get_desktop_state '{"screenshot_out_file":"/tmp/s.png"}'
rocket gui desk1 call get_window_state '{"pid":123,"window_id":456}'
rocket gui desk1 call type_text '{"pid":123,"window_id":456,"text":"ls -la\n"}'
```

Record the session as an MP4 (needs `ffmpeg` on the host; the desktop profile only):

```
rocket gui desk1 record start --out C:/runs/session.mp4 [--fps 10]   # tool: record_start
rocket gui desk1 record stop                                         # tool: record_stop; "file" is the finished MP4
```

Recording reads the same VNC stream as the live screen and never runs anything inside the VM.
Start and stop a recording around the work you want to keep. A VM that stops or is removed while
recording is finalized first.

- Get `pid` and `window_id` from `get_desktop_state`. It lists visible windows.
- Input goes to the target window without taking focus (background delivery through a virtual keyboard).
- Telemetry is turned off in the image. Turn it on with `rocket exec desk1 -- ~/.local/bin/cua-driver telemetry enable`.
- Known limit (documented by CUA Driver): background input needs real Xorg plus `/dev/uinput`. The image uses a
  dummy-driver Xorg server, so this works here. Use `delivery_mode:"foreground"` only if background input fails.

## Boxes: small machines with a browser

```
rocket create b1 --profile box          # 2 CPU, 2 GB RAM, 5 GB disk, no Docker, Chromium
rocket exec b1 -- uname -a
rocket stop b1 && rocket rm b1
```

- `box` is an Alpine guest with sshd, sudo, a small X session (openbox, tint2 taskbar, xterm, desktop icons) and Chromium. The app shows its screen as Live screen. Use `docker` when you need Docker, `desktop` for CUA Driver GUI control.
- A host runs at most 10 running boxes (`VMCTL_BOX_MAX`). A start is refused if the running boxes plus the new one would exceed the
  memory budget (`VMCTL_BOX_BUDGET_MB`, default 80% of host RAM). Each box counts its RAM plus 64 MB of overhead.
- Boot is still a full VM boot plus first-boot apk install. The GUI and Chromium add a few hundred MB to that install, so `wait` takes minutes on the first boot, not seconds.
- Ten boxes at the 2 GB default need about 20.6 GB of host RAM (10 × (2048 + 64) MB). The budget error message states this.

## HTTP API (same thing, for programmatic use)

Base URL `http://127.0.0.1:7878`. Token: the contents of the file `token` in the data directory
(`%LOCALAPPDATA%\vmctl` on Windows, `~/Library/Application Support/vmctl` on macOS, `~/.local/share/vmctl` on Linux).
Send `Authorization: Bearer <token>`.

| Method and path | Body / query |
| --- | --- |
| `GET /vms` | |
| `POST /vms` | `{"name","profile","cpus","memoryMB","diskGB","start"}` |
| `GET /vms/{name}` | |
| `POST /vms/{name}/start`, `POST /vms/{name}/stop` | |
| `POST /vms/{name}/wait?timeout=600` | |
| `POST /vms/{name}/exec` | `{"command": "...", "timeoutSec": 600}` |
| `DELETE /vms/{name}` | |
| `GET /vms/{name}/gui/tools` | desktop profile: CUA Driver tool list |
| `POST /vms/{name}/gui/call` | `{"tool": "...", "args": {...}}`: one CUA Driver tool call |
| `POST /vms/{name}/record/start` | `{"out": "<absolute path>.mp4", "fps": 10}`: record_start (desktop only) |
| `POST /vms/{name}/record/stop` | No body: record_stop. Returns `{"file", "bytes", "durationSec", ...}` |
| `POST /vms/{name}/files?to=<remote path>&name=<file name>` | Raw file body (not JSON): copy into the VM. Returns `{"remotePath", "bytes"}` |

## Limits to know

- The VM is a disposable sandbox. Login is key-only as user `alpine`; the key is per VM.
- Profiles: `docker` (Docker, git, curl, bash) and `android` (adds JDK 17 for headless Gradle builds).
  **Android Studio is not included**: it is a GUI app of about 1 GB and does not fit a small headless image.
- Base image: Alpine Linux 3.21.7 cloud image (about 165 MB on x86_64, downloaded once and SHA-512 verified).
- First `create` on a machine downloads the base image; later creates are seconds plus boot time.
- VMs use user-mode networking. The guest reaches the internet; the host reaches guest ssh at `127.0.0.1:<sshPort>`.
  Docker's port 2375 is not exposed; run docker through `exec`.
- Acceleration: WHPX (Windows), KVM (Linux, needs `/dev/kvm` access), HVF (macOS). Without it, QEMU falls back to slow emulation.
