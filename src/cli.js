'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const P = require('./platform');
const transfer = require('./transfer');

const USAGE = `rocket - small Linux VMs with Docker, on Windows, Linux and macOS

  rocket doctor                         check this machine (QEMU, ssh, acceleration)
  rocket serve [--port 7878]            start the daemon; keep it running
  rocket create <name> [--profile docker|android|box|android-emu] [--cpus 2] [--memory 2048] [--disk 20] [--no-start]
                                        box: 2 CPU, 2 GB, 5 GB, no Docker, small GUI with Chromium; up to 10 running per host
                                        android-emu: Android emulator, needs nested KVM (Linux x86_64 only)
  rocket create <name> --provider hetzner [--region fsn1] [--size cx22] [--no-start]
                                        a cloud box on Hetzner (docker profile, Debian 12); needs a token (see cloud login)
  rocket cloud login hetzner [--token <t>]
                                        save a Hetzner API token (or pipe it on stdin, which keeps it out of shell history)
  rocket android <name> start [--accept-android-sdk-license]
                                        install the SDK on first use and start the emulator (accept the Android SDK licence once)
  rocket android <name> stop
  rocket android <name> status          stopped | booting | running
  rocket list
  rocket info <name>
  rocket start <name>
  rocket stop <name>
  rocket wait <name> [--timeout 600]    block until Docker is ready inside the VM
  rocket exec <name> -- <shell command> run a command inside the VM (over ssh, user "alpine", sudo ok)
  rocket gui <name> tools               list CUA Driver tools (desktop profile)
  rocket gui <name> call <tool> ['<json>'] run one CUA Driver tool in the VM's desktop
  rocket gui <name> record start --out <file.mp4> [--fps 10]
                                        record the desktop to an MP4 on this machine (needs ffmpeg)
  rocket gui <name> record stop         finish the recording and print the MP4 path
  rocket cp <local-file> <vm>:<remote-path>
                                        copy a host file into a running VM over ssh (folder targets end in "/")
  rocket rm <name>                      stop and delete a VM

All commands print JSON. VMCTL_PORT changes the daemon port (default 7878).`;

function parse(argv) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      flags._rest = argv.slice(i + 1);
      break;
    }
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function num(v) {
  return v === undefined ? undefined : Number(v);
}

function port() {
  return Number(process.env.VMCTL_PORT || 7878);
}

// Uses node:http rather than fetch: fetch (undici) aborts after 300s without headers,
// and waits such as `rocket wait` legitimately run longer than that.
function api(method, route, body) {
  const tokenFile = path.join(P.dataDir(), 'token');
  if (!fs.existsSync(tokenFile)) return Promise.reject(new Error('rocket daemon has never run. Start it with: rocket serve'));
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: port(),
        path: route,
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'x-rocket-source': 'cli',
          ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let parsed = {};
          try { parsed = JSON.parse(data || '{}'); } catch { /* non-JSON error body */ }
          if (res.statusCode >= 400) reject(new Error(parsed.error || `HTTP ${res.statusCode}`));
          else resolve(parsed);
        });
      },
    );
    req.on('error', () => reject(new Error('rocket daemon is not running. Start it with: rocket serve')));
    req.setTimeout(0);
    if (payload) req.write(payload);
    req.end();
  });
}

const HINTS = {
  win32: 'Install QEMU from https://www.qemu.org/download/#windows (add its folder to PATH or set VMCTL_QEMU_DIR). Enable "Windows Hypervisor Platform" for fast VMs.',
  darwin: 'brew install qemu   (then Apple Silicon hosts need no extra firmware; if prompted, set VMCTL_UEFI)',
  linux: 'Debian/Ubuntu: sudo apt install qemu-system-x86 qemu-system-arm qemu-utils openssh-client ovmf qemu-efi-aarch64\nFedora: sudo dnf install qemu-system-x86 qemu-system-aarch64 qemu-img openssh-clients edk2-aarch64',
};

function doctor() {
  const qemu = P.findExe(`qemu-system-${P.HOST_ARCH}`);
  const checks = {
    host: `${P.OS}/${P.HOST_ARCH}`,
    dataDir: P.dataDir(),
    qemuSystem: qemu,
    qemuImg: P.findExe('qemu-img'),
    ffmpeg: P.findExe('ffmpeg'), // optional: only `rocket gui <name> record` needs it
    ssh: P.findExe('ssh'),
    sshKeygen: P.findExe('ssh-keygen'),
    accel: qemu ? P.pickAccel(P.HOST_ARCH, qemu) : null,
    uefiFirmware: P.HOST_ARCH === 'aarch64' ? P.uefiFirmware() : 'not needed',
    // Optional: only the android-emu profile needs it. Not part of "ok".
    nestedKvm: P.nestedKvm(),
  };
  const missing = ['qemuSystem', 'qemuImg', 'ssh', 'sshKeygen'].filter((k) => !checks[k]);
  if (P.HOST_ARCH === 'aarch64' && !checks.uefiFirmware) missing.push('uefiFirmware');
  return {
    ok: missing.length === 0,
    missing,
    hint: missing.length ? HINTS[P.OS] || HINTS.linux : undefined,
    ...checks,
  };
}

function out(data) {
  console.log(JSON.stringify(data, null, 2));
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { pos, flags } = parse(rest);
  const name = pos[0];
  const command = flags._rest ? flags._rest.join(' ') : pos.slice(1).join(' ');

  switch (cmd) {
    case undefined:
    case 'help':
    case '--help':
      console.log(USAGE);
      return;
    case 'doctor':
      return out(doctor());
    case 'serve': {
      const { startServer } = require('./server');
      startServer(num(flags.port) || port());
      return; // keeps running
    }
    case 'create':
      return out(await api('POST', '/vms', {
        name,
        profile: flags.profile,
        provider: flags.provider,
        region: flags.region,
        serverType: flags.size,
        cpus: num(flags.cpus),
        memoryMB: num(flags.memory),
        diskGB: num(flags.disk),
        start: !flags['no-start'],
      }));
    case 'cloud': {
      // Runs in this process: it only saves the token locally and checks it with Hetzner.
      if (pos[0] !== 'login' || pos[1] !== 'hetzner') throw new Error('usage: rocket cloud login hetzner [--token <t>]');
      const token = typeof flags.token === 'string' ? flags.token : fs.readFileSync(0, 'utf8');
      return out(await require('./cloud').login(token));
    }
    case 'list':
      return out(await api('GET', '/vms'));
    case 'info':
      return out(await api('GET', `/vms/${name}`));
    case 'start':
      return out(await api('POST', `/vms/${name}/start`));
    case 'stop':
      return out(await api('POST', `/vms/${name}/stop`));
    case 'wait':
      return out(await api('POST', `/vms/${name}/wait?timeout=${num(flags.timeout) || 600}`));
    case 'exec': {
      if (!command) throw new Error('usage: rocket exec <name> -- <command>');
      return out(await api('POST', `/vms/${name}/exec`, { command }));
    }
    case 'android': {
      const sub = pos[1];
      if (sub === 'start') {
        return out(await api('POST', `/vms/${name}/android/start`, { acceptLicense: Boolean(flags['accept-android-sdk-license']) }));
      }
      if (sub === 'stop') return out(await api('POST', `/vms/${name}/android/stop`));
      if (sub === 'status') return out(await api('GET', `/vms/${name}/android`));
      throw new Error('usage: rocket android <name> start|stop|status [--accept-android-sdk-license]');
    }
    case 'rm':
      return out(await api('DELETE', `/vms/${name}`));
    case 'cp': {
      // rocket cp <local-file> <vm>:<remote-path>. The VM name never contains ":", so split at the first one.
      const dest = pos[1] || '';
      const at = dest.indexOf(':');
      if (!pos[0] || at <= 0 || at === dest.length - 1) {
        throw new Error('usage: rocket cp <local-file> <vm>:<remote-path>');
      }
      return out(await transfer.copyToVm(dest.slice(0, at), pos[0], dest.slice(at + 1)));
    }
    case 'gui': {
      if (pos[1] === 'tools') return out(await api('GET', `/vms/${name}/gui/tools`));
      if (pos[1] === 'record' && pos[2] === 'start') {
        if (typeof flags.out !== 'string') throw new Error('usage: rocket gui <name> record start --out <file.mp4> [--fps 10]');
        // The daemon may run in another folder, so the path is made absolute here.
        return out(await api('POST', `/vms/${name}/record/start`, { out: path.resolve(flags.out), fps: num(flags.fps) }));
      }
      if (pos[1] === 'record' && pos[2] === 'stop') return out(await api('POST', `/vms/${name}/record/stop`));
      if (pos[1] === 'call' && pos[2]) {
        let args = {};
        if (pos[3]) {
          try { args = JSON.parse(pos[3]); } catch { throw new Error('gui call args must be a JSON object'); }
        }
        return out(await api('POST', `/vms/${name}/gui/call`, { tool: pos[2], args }));
      }
      throw new Error('usage: rocket gui <name> tools | rocket gui <name> call <tool> [\'<json args>\']');
    }
    default:
      throw new Error(`unknown command "${cmd}". Run: rocket help`);
  }
}

module.exports = { main, parse, doctor };
