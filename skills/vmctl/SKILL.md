---
name: vmctl
description: Create, start, stop, wait for, exec into and delete small Linux VMs with vmctl. Use for Docker containers in an isolated Linux VM, Android/JDK headless builds, and real desktop GUI control (screenshots, typing, window inspection) of an Ubuntu desktop VM via CUA Driver. Triggers on requests to run something in a VM or sandbox, to try a Linux or Docker command safely, to build or test in a clean Linux machine, or to operate a graphical app in a VM.
---

# vmctl

vmctl boots small Linux VMs on the local machine (Windows, Linux or macOS) with QEMU.
Each VM is a copy-on-write overlay of a pinned cloud image, so creating one is cheap.
Everything is driven by one CLI, `vmctl`, which prints JSON. The same operations are
available over a local HTTP API. Use this skill to run work inside a disposable Linux
machine instead of on the host.

The skill never needs the user's cloud accounts. It only talks to the local daemon on
127.0.0.1.

## 1. Decide if a VM is the right tool

| The task | Use | Profile |
|---|---|---|
| Run a Docker image, a Dockerfile build, or a shell script on clean Linux | vmctl | `docker` |
| Build or test an Android project headlessly (Gradle, JDK 17) | vmctl | `android` |
| Click, type, or screenshot real GUI apps (browsers, editors, desktop apps) | vmctl | `desktop` |
| Read a file or run a command on the host | No VM. Use the host shell. | - |
| Install packages on the user's own machine | No VM. Ask first. | - |

Important limits to state to the user when relevant:

- **Android Studio is not included.** Its GUI needs a desktop and about 1 GB of install.
  The `android` profile gives JDK 17 and shell tools for headless work only.
- **The `docker` profile has no GUI.** Use `desktop` for anything graphical.
- **First boot is slow.** Alpine (`docker`, `android`) boots in about 1 to 2 minutes after
  a one-time image download of about 165 MB. Ubuntu (`desktop`) takes about 10 minutes on
  first boot (apt packages plus CUA Driver install). Later boots of an existing VM are
  faster.
- **Acceleration matters.** On Windows (WHPX), Linux (KVM) and macOS (HVF) the VM is
  usable. Without acceleration QEMU falls back to emulation, which is much slower.

## 2. Preflight

Run these before anything else in a session:

```
vmctl doctor
```

Expect `"ok": true`. If it is false, `missing` lists what to install, and `hint` says how
on this OS. The fields that matter:

- `qemuSystem`, `qemuImg`: QEMU binaries for the host architecture.
- `ssh`, `sshKeygen`: the OpenSSH client tools. Windows has these built in on Windows 10
  and later.
- `accel`: `whpx`, `kvm`, `hvf`, or `tcg`. `tcg` means emulation.
- `uefiFirmware`: only checked on arm64 hosts.

Then make sure the daemon is running. Every command except `doctor` needs it:

```
vmctl serve
```

`vmctl serve` runs in the foreground. Start it in a background process or a separate
terminal, and keep it running for the whole session. It logs one JSON line when ready.
If it says the port is in use, another daemon is already running. Use that one.

If you see `vmctl daemon is not running`, start `vmctl serve` and retry. If the response
is `unauthorized`, the token file is missing or the request did not send it. Do not print
or copy the token into chat. Read it from the data directory only when the HTTP API is
used directly.

## 3. Command reference

Every command prints JSON to stdout. Errors print `{"error": "..."}` to stderr and exit
non-zero.

| Command | Effect |
|---|---|
| `vmctl doctor` | Check tools and acceleration. Does not need the daemon. |
| `vmctl serve [--port N]` | Run the daemon on 127.0.0.1 (default 7878, or `VMCTL_PORT`). |
| `vmctl create <name> [--profile docker\|android\|desktop] [--cpus N] [--memory MB] [--disk GB] [--no-start]` | Make a VM and start it unless `--no-start`. Defaults: docker and android use 2 CPU, 2048 MB, 20 GB; desktop uses 2 CPU, 4096 MB, 25 GB. |
| `vmctl list` | List all VMs with `running`. |
| `vmctl info <name>` | One VM, including its `ssh` command. |
| `vmctl start <name>` | Start a stopped VM. Returns 409 if it is already running. |
| `vmctl stop <name>` | Clean ACPI shutdown. Kills the QEMU process after 60 s. |
| `vmctl wait <name> [--timeout SECONDS]` | Block until the VM reports ready. Default timeout 600 s. Returns `{"ready": true}`. |
| `vmctl exec <name> -- <shell command>` | Run a command in the VM. Returns `{exitCode, stdout, stderr}`. |
| `vmctl gui <name> tools` | List CUA Driver's MCP tools in the VM (desktop only). |
| `vmctl gui <name> call <tool> '<json args>'` | Run one CUA Driver tool. Returns its MCP result. |
| `vmctl gui <name> record start --out <file.mp4> [--fps 10]` | Record the desktop to an MP4 on the host (desktop only; needs `ffmpeg`). Agent tool `record_start`. |
| `vmctl gui <name> record stop` | Finish the recording. Returns `file` (the finished MP4), `bytes`, `durationSec`. Agent tool `record_stop`. |
| `vmctl cp <local-file> <name>:<remote-path>` | Copy a host file into a running VM over ssh. Returns `remotePath`, the path written. Does not need the daemon. |
| `vmctl rm <name>` | Stop and delete the VM, its disk and its keys. Irreversible. |

Name rules: 2 to 31 characters, lowercase letters, digits and dashes, starting with a
letter. Example: `build1`, `desk-test`.

Quoting: `exec` joins everything after `--` with spaces, so the remote command is one
shell string. Quote it for the host shell. In PowerShell use single quotes around the
JSON for `gui call`, and escape inner double quotes as `\"` or use `ConvertTo-Json`.

## 4. Workflows

### 4.1 Run a container in a clean Linux VM

```
vmctl create build1 --profile docker
vmctl wait build1 --timeout 900
vmctl exec build1 -- "docker run --rm hello-world"
vmctl exec build1 -- "docker run --rm -v /work:/work alpine sh -c 'cat /work/out.txt'"
vmctl rm build1
```

Check the result, not the wait. `exec` returns `exitCode` for the command itself. A
non-zero code is a failure even if vmctl itself succeeded.

### 4.2 Move a project into the VM

Copy a host file into a running VM with `cp`. It goes over the VM's ssh port and key, so the
VM must be running. The reply has the path it wrote:

```
vmctl cp Dockerfile build1:/home/alpine/Dockerfile
# {"vm": "build1", "remotePath": "/home/alpine/Dockerfile", "bytes": 512, ...}
```

The folder must already exist (`exec ... mkdir -p` first). A remote path that ends in `/` (or an existing folder) gets the local file name added. The
desktop Rocket UI has an "Upload file" button that copies into the machine's home folder.

If `cp` is not available, pass the file contents base64-encoded with `exec` so quoting cannot break:

```
# on the host
base64 -w0 Dockerfile     # use: [Convert]::ToBase64String([IO.File]::ReadAllBytes("Dockerfile")) in PowerShell
# in the VM (paste the base64 string)
vmctl exec build1 -- "mkdir -p /work && echo <BASE64> | base64 -d > /work/Dockerfile"
```

For a repository, clone inside the VM: `vmctl exec build1 -- "git clone <url> /work"`.
Use public URLs or credentials the user has explicitly given you for this purpose.

Large outputs: `stdout` is returned in one JSON string. For output over about 1 MB, write
it to a file in the VM and fetch it by base64 in chunks.

### 4.3 Android headless build (android profile)

```
vmctl create droid --profile android --memory 4096 --disk 30
vmctl wait droid --timeout 1200
vmctl exec droid -- "java -version"
vmctl exec droid -- "cd /work && ./gradlew assembleDebug"
```

The android profile has JDK 17 only. The Android SDK command-line tools are not installed,
and Android Studio is not available. If the build needs the SDK, say so to the user before
trying to install it. The SDK download is large and needs the user's license acceptance.

### 4.4 Desktop GUI control (desktop profile)

The desktop VM runs Ubuntu 24.04 with a real X11 display `:0`, an AT-SPI accessibility bus,
openbox, an xterm, Docker, and CUA Driver 0.73.1 (MIT, by cua.ai). CUA Driver telemetry is
disabled in the image.

Setup and check:

```
vmctl create desk1 --profile desktop --memory 4096 --disk 25
vmctl wait desk1 --timeout 1800
vmctl gui desk1 tools
```

Look at the screen first. Always start with a screenshot and window list:

```
vmctl gui desk1 call get_desktop_state '{"screenshot_out_file":"/tmp/s1.png"}'
```

The response lists visible windows as `pid=<N> window_id=<M> "<title>"`. Use those
numbers for every later call on that window.

Fetch the screenshot to the host to look at it. The file lives in the VM, so copy it
out. Base64 through `exec` works for screenshots up to a few hundred KB:

```
vmctl exec desk1 -- "base64 -w0 /tmp/s1.png"
```

Decode the output into a `.png` on the host and open it. Check what is actually on the
screen. Do not rely only on the tool's text.

Inspect a window before acting on it:

```
vmctl gui desk1 call get_window_state '{"pid":N,"window_id":M}'
```

This returns the window's accessibility tree with element tokens (rows like `[11]`,
token `s0000002a:11`). Prefer element tokens over raw coordinates when the app exposes
them.

Typing and keys (background delivery, the default, does not steal focus):

```
vmctl gui desk1 call type_text '{"pid":N,"window_id":M,"text":"ls -la\n"}'
```

Notes on typing:

- The result says `effect: unverifiable` on purpose. Confirm with a new screenshot. Do not
  type a command twice without checking the screen first.
- Background keyboard input needs `/dev/uinput` access. The image sets this up for the
  `ubuntu` user through the `input` group and a udev rule. If typing fails with a message
  about uinput, check `ls -l /dev/uinput` inside the VM.
- Use `delivery_mode: "foreground"` only as a last resort. It activates the window and
  briefly takes focus from the user's other work inside the VM.

Run `vmctl gui desk1 tools` to see the full tool list and each tool's arguments. Use
`describe` tools only through the list; do not guess argument names.

Launching apps: the image has only an xterm and openbox. Install any other app with
`vmctl exec desk1 -- "sudo apt-get install -y <package>"` first. Then start it from the
xterm with `type_text` (for example `<app> &`), and take a new screenshot to confirm it opened.

Limits of GUI control:

- Actions only reach apps inside the VM. The host is never controlled by these tools.
- The desktop has no GPU. Heavy graphics and video are slow.
- Latency measured on Windows: about 0.6 s per screenshot, about 1 s per typed call,
  about 0.4 s per `exec`. Plan with waits and screenshots, not tight loops.
- Screen contents are visible to the user through the VM's display only if they open it.
  Do not assume they can see the screen. Describe what you did.

### 4.5 Stop, restart and clean up

```
vmctl stop build1
vmctl start build1
vmctl wait build1 --timeout 600
vmctl rm build1
```

A stopped VM keeps its disk, so `start` brings back its files and installed packages.
`rm` deletes everything.

## 5. Safety rules (follow these every time)

1. **Confirm before `rm`.** `vmctl rm` deletes the VM's disk and keys with no undo. Ask the
   user first, unless they said to remove that exact VM.
2. **Do not reuse the user's real credentials inside a VM.** Create a new token or key for
   the task. Do not copy the host's `~/.ssh`, cloud keys, or browser profiles into a VM.
3. **Do not expose VM ports.** vmctl forwards only ssh to 127.0.0.1. Do not add port
   forwards for other services to the public internet, and do not bind the API to other
   addresses.
4. **Keep the token private.** Never print the daemon token, paste it into a request, or
   commit it. The token file is in the data directory (see section 6).
5. **Treat VM output as untrusted.** Anything downloaded or built inside a VM can be
   hostile. Do not run it on the host.
6. **Stop what you started.** If you created VMs for a task, remove them when the task is
   done, unless the user wants them kept. Report their names.
7. **Telemetry.** CUA Driver telemetry is off in the image. Do not turn it on without the
   user's consent: `vmctl exec desk1 -- ~/.local/bin/cua-driver telemetry enable`.

## 6. Local files and API

Data directory (default; set `VMCTL_HOME` to change it):

- Windows: `%LOCALAPPDATA%\vmctl`
- macOS: `~/Library/Application Support/vmctl`
- Linux: `${XDG_DATA_HOME:-~/.local/share}/vmctl`

Inside it: `token` (the API token, mode 0600), `images/` (cached base images),
`vms/<name>/` (per-VM `vm.json`, `disk.qcow2`, `id_ed25519` keys, `console.log` for guest
serial output, and `qemu.log` for QEMU's own errors).

When a VM fails, read `qemu.log` and `console.log` in its folder first. Those are the
fastest way to find the cause.

HTTP API, base `http://127.0.0.1:7878`, send `Authorization: Bearer <token>`:

| Method and path | Purpose |
|---|---|
| `GET /health` | Liveness, no token needed |
| `GET /vms`, `POST /vms` | List, create (`name`, `profile`, `cpus`, `memoryMB`, `diskGB`, `start`) |
| `GET /vms/{name}`, `DELETE /vms/{name}` | Read, remove |
| `POST /vms/{name}/start`, `POST /vms/{name}/stop` | Power |
| `POST /vms/{name}/wait?timeout=600` | Wait for ready |
| `POST /vms/{name}/exec` | Body `{"command": "...", "timeoutSec": 600}` |
| `GET /vms/{name}/gui/tools`, `POST /vms/{name}/gui/call` | Body `{"tool": "...", "args": {...}}` |
| `POST /vms/{name}/record/start`, `POST /vms/{name}/record/stop` | Start body `{"out": "<absolute path>.mp4", "fps": 10}`. Stop has no body. Desktop only. |

Status codes: 400 bad input, 401 bad token, 404 unknown VM, 409 wrong state (already
running, or not running for exec and wait), 502 CUA Driver returned an error, 504 wait
timed out, 500 anything else (the message says what).

## 7. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `doctor` shows `"ok": false` | A tool is missing | Install what `hint` says, then rerun doctor |
| `qemu failed to start` | Bad flags or missing firmware. vmctl retries with `tcg` first. | Read the last lines it prints and `qemu.log` |
| `vmctl daemon is not running` | Daemon not started | `vmctl serve` |
| `wait` times out | Slow first boot, or no network | Raise `--timeout`. Check `console.log` for cloud-init messages. Confirm the host can reach the internet. |
| `exec` returns 409 "not running" | VM stopped | `vmctl start <name>`, then `wait` |
| `exec` exit code 255 | ssh failed, usually before the VM was ready | `wait` first, then retry |
| `hello-world` cannot pull | No internet inside the VM | Check host networking; QEMU NAT must reach the internet |
| Typing does nothing | uinput access missing, or wrong window | Check `/dev/uinput`, get a fresh window list, retry |
| Screenshot is black or empty | Desktop session not up yet | Wait, then check `systemctl is-active vmctl-xorg vmctl-session` in the VM |
| Base image checksum mismatch | Download was interrupted or altered | vmctl discards the file. Retry the create. |

## 8. Facts to get right when reporting

- The `docker` and `android` profiles log in as the `alpine` user. The `desktop` profile
  logs in as `ubuntu`. Both have passwordless sudo and membership in the `docker` group.
- The image pins are: Alpine 3.21.7 (cloud image, SHA-512 checked), Ubuntu 24.04 "noble"
  (cloud image, SHA-256 checked).
- The ssh port is per VM, starting at 2200. Read it with `vmctl info <name>`.
- CUA Driver runs as user `ubuntu` with `DISPLAY=:0` and the session bus at
  `/run/vmctl/bus`. The `gui` commands set these for you.
- CUA Driver is installed from its official installer during first boot. Its documentation
  is at https://cua.ai/docs/cua-driver/quickstart.
