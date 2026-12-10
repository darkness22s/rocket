'use strict';
// VM lifecycle: create (overlay disk + ssh key), start/stop (QEMU + QMP), exec and wait (ssh).

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const P = require('./platform');
const image = require('./image');
const seed = require('./seed');
const proc = require('./proc');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const NAME_RE = /^[a-z][a-z0-9-]{1,30}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function validateName(name) {
  return typeof name === 'string' && NAME_RE.test(name);
}

// ---------- state on disk: <dataDir>/vms/<name>/vm.json ----------

function vmDir(name) {
  return path.join(P.dataDir(), 'vms', name);
}
function logPath(name) {
  return path.join(vmDir(name), 'console.log');
}
function qemuLogPath(name) {
  return path.join(vmDir(name), 'qemu.log');
}
function readVm(name) {
  const f = path.join(vmDir(name), 'vm.json');
  if (!fs.existsSync(f)) return null;
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}
function writeVm(vm) {
  fs.mkdirSync(vmDir(vm.name), { recursive: true });
  fs.writeFileSync(path.join(vmDir(vm.name), 'vm.json'), JSON.stringify(vm, null, 2));
}
function mustGet(name) {
  const vm = readVm(name);
  if (!vm) throw new HttpError(404, `no such vm: ${name}`);
  return vm;
}
function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

// A VM is running only while its pid is alive AND it is still the qemu process recorded at launch
// (see proc.js). Verdicts are cached per pid and start time, so a running VM is not re-checked on every
// poll (on Windows the check starts PowerShell).
const verifiedPids = new Map(); // "pid|startedAt" -> boolean
function isLocalRunning(vm) {
  if (!vm.pid || !isAlive(vm.pid)) {
    for (const key of verifiedPids.keys()) if (key.startsWith(`${vm.pid}|`)) verifiedPids.delete(key);
    return false;
  }
  // VMs launched before start times were recorded have no pidStartedAt: their pid cannot be verified, so it is trusted.
  if (!vm.pidStartedAt) return true;
  const key = `${vm.pid}|${vm.pidStartedAt}`;
  if (!verifiedPids.has(key)) {
    verifiedPids.set(key, proc.isRecordedQemu(proc.processInfo(vm.pid), vm.pidStartedAt));
  }
  return verifiedPids.get(key);
}

// A cloud box is running when it has a server. A local VM is running when its QEMU process is verified alive.
function isRunning(vm) {
  if (vm.provider === 'hetzner') return Boolean(vm.remote && vm.remote.serverId);
  return isLocalRunning(vm);
}

// Who asked for a start, from the X-Rocket-Source header. Anything else, or no header, is recorded as "api".
const START_SOURCES = ['ui', 'cli', 'api', 'restore'];
function startSource(header) {
  return START_SOURCES.includes(header) ? header : 'api';
}

// Saves who started the VM and appends the start to <dataDir>/starts.log.
function recordStart(vm, by) {
  vm.lastStart = { by, at: new Date().toISOString() };
  fs.appendFileSync(path.join(P.dataDir(), 'starts.log'), `${JSON.stringify({ name: vm.name, ...vm.lastStart })}\n`);
}

// Where ssh goes. Local VMs: the host forward on 127.0.0.1. Cloud boxes: the public IP, with the host key pinned.
function sshTarget(vm) {
  if (vm.provider === 'hetzner') {
    return { host: vm.remote && vm.remote.ip, port: 22, hostsFile: path.join(vmDir(vm.name), 'known_hosts'), strict: 'yes' };
  }
  return { host: '127.0.0.1', port: vm.sshPort, hostsFile: os.devNull, strict: 'no' };
}

function view(vm) {
  const { keyPath, disk, sshPublicKey, vncPassword, ...rest } = vm; // eslint-disable-line no-unused-vars
  const t = sshTarget(vm);
  return {
    ...rest,
    running: isRunning(vm),
    screen: seed.hasScreen(vm.profile), // the app shows a live screen for this VM
    ssh: t.host ? `ssh -i ${keyPath} -p ${t.port} ${vm.user}@${t.host}` : null,
  };
}
function tail(file, lines) {
  if (!fs.existsSync(file)) return '(no log)';
  return fs.readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n');
}

function listVms() {
  const dir = path.join(P.dataDir(), 'vms');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .map(readVm)
    .filter(Boolean)
    .map(view);
}
function getVm(name) {
  return view(mustGet(name));
}

// ---------- helpers ----------

function runOrThrow(exe, args) {
  if (!exe) throw new HttpError(500, 'required tool not found; run `rocket doctor`');
  const r = spawnSync(exe, args, { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) {
    throw new HttpError(500, `${path.basename(exe)} failed: ${(r.stderr || r.stdout || '').trim()}`);
  }
  return r;
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '127.0.0.1');
  });
}

async function allocPorts(count) {
  const used = new Set(listVms().flatMap((v) => [v.sshPort, v.qmpPort, v.vncPort, v.adbPort].filter(Boolean)));
  const out = [];
  for (let p = 2200; out.length < count; p++) {
    if (p > 65000) throw new HttpError(500, 'no free local ports');
    if (!used.has(p) && (await portFree(p))) out.push(p);
  }
  return out;
}

// ---------- box capacity ----------
// A box is a full QEMU VM, so each running box costs its guest RAM plus a fixed host-side overhead
// for the QEMU process. The budget is checked before a box starts; it is an estimate, not a measurement.
const MB = 1024 * 1024;
const BOX_OVERHEAD_MB = 64;

// Limits come from the environment, with defaults: 10 running boxes, and 80% of host RAM as the budget.
function boxLimits(env = process.env, totalMemMB = os.totalmem() / MB) {
  return {
    maxBoxes: Number(env.VMCTL_BOX_MAX) || 10,
    budgetMB: Number(env.VMCTL_BOX_BUDGET_MB) || Math.floor(totalMemMB * 0.8),
  };
}

// Returns an error message if one more box of memoryMB cannot start next to runningBoxes, else null.
function boxCapacityError(runningBoxes, memoryMB, limits) {
  if (runningBoxes.length + 1 > limits.maxBoxes) {
    return `${runningBoxes.length} boxes are already running; this host allows ${limits.maxBoxes} (VMCTL_BOX_MAX). Stop or remove one first`;
  }
  const used = runningBoxes.reduce((sum, b) => sum + b.memoryMB + BOX_OVERHEAD_MB, 0);
  const need = memoryMB + BOX_OVERHEAD_MB;
  if (used + need > limits.budgetMB) {
    const full = limits.maxBoxes * need; // RAM that maxBoxes boxes of this size need, overhead included
    return `memory budget exceeded: running boxes use ${used} MB, this one needs ${need} MB, budget is ${limits.budgetMB} MB (VMCTL_BOX_BUDGET_MB). ${limits.maxBoxes} boxes of ${memoryMB} MB each need ${full} MB (${(full / 1024).toFixed(1)} GB) of host RAM`;
  }
  return null;
}

// QMP over TCP works the same on every OS (unix sockets do not exist on Windows).
function qmp(port, command) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    let stage = 0; // 0 greeting, 1 capabilities sent, 2 command sent
    sock.setTimeout(5000, () => {
      sock.destroy();
      reject(new Error('qmp timeout'));
    });
    sock.on('error', reject);
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.event) continue;
        if (stage === 0 && msg.QMP) {
          stage = 1;
          sock.write(JSON.stringify({ execute: 'qmp_capabilities' }) + '\n');
        } else if (stage === 1 && ('return' in msg || 'error' in msg)) {
          stage = 2;
          sock.write(JSON.stringify({ execute: command }) + '\n');
        } else if (stage === 2) {
          sock.end();
          if ('error' in msg) reject(new Error(msg.error.desc));
          else resolve(msg);
        }
      }
    });
  });
}

// ---------- commands ----------

async function create({ name, profile = 'docker', provider = 'local', region, serverType, cpus, memoryMB, diskGB, start = true }, apiPort, by = 'api') {
  if (!validateName(name)) {
    throw new HttpError(400, 'name must be 2-31 chars: lowercase letters, digits, dashes; start with a letter');
  }
  const prof = seed.PROFILES[profile];
  if (!prof) {
    throw new HttpError(400, `unknown profile "${profile}". Use one of: ${Object.keys(seed.PROFILES).join(', ')}`);
  }
  if (prof.requiresNestedKvm && !P.nestedKvm()) {
    throw new HttpError(400, `profile "${profile}" needs nested KVM: a Linux x86_64 host with /dev/kvm and kvm_intel or kvm_amd nested=1. Windows, macOS and arm64 hosts are not supported (see rocket doctor)`);
  }
  cpus = cpus ?? prof.cpus ?? 2;
  memoryMB = memoryMB || prof.memoryMB || 2048;
  diskGB = diskGB || prof.diskGB || 20;
  for (const [label, v, min, max] of [['cpus', cpus, 1, 16], ['memoryMB', memoryMB, 512, 32768], ['diskGB', diskGB, 5, 500]]) {
    if (!Number.isInteger(v) || v < min || v > max) {
      throw new HttpError(400, `${label} must be an integer between ${min} and ${max}`);
    }
  }
  if (readVm(name)) throw new HttpError(409, `vm "${name}" already exists`);
  if (provider !== 'local' && provider !== 'hetzner') throw new HttpError(400, 'provider must be "local" or "hetzner"');
  if (provider === 'hetzner') return require('./cloud').create({ name, profile, region, serverType, start });

  const base = await image.ensureBaseImage(prof.base, P.HOST_ARCH);
  const dir = vmDir(name);
  fs.mkdirSync(dir, { recursive: true });
  try {
    const keyPath = path.join(dir, 'id_ed25519');
    runOrThrow(P.findExe('ssh-keygen'), ['-q', '-t', 'ed25519', '-N', '', '-C', `vmctl-${name}`, '-f', keyPath]);
    const sshPublicKey = fs.readFileSync(`${keyPath}.pub`, 'utf8').trim();

    // Copy-on-write overlay: each VM costs only the blocks it writes.
    const disk = path.join(dir, 'disk.qcow2');
    runOrThrow(P.findExe('qemu-img'), ['create', '-q', '-f', 'qcow2', '-F', 'qcow2', '-b', base, disk, `${diskGB}G`]);

    // adbPort is the host end of the guest's adb server (port 5037), only for the Android profile.
    const [sshPort, qmpPort, vncPort, adbPort] = await allocPorts(prof.requiresNestedKvm ? 4 : 3);
    // Per-VM VNC password. It only protects the screen stream from other local users on the host.
    const vncPassword = crypto.randomBytes(12).toString('base64url');
    writeVm({
      name, profile, kind: prof.kind || 'vm', base: prof.base, user: prof.user, arch: P.HOST_ARCH, cpus, memoryMB, diskGB,
      sshPort, qmpPort, vncPort, adbPort, vncPassword, apiPort, keyPath, disk, sshPublicKey,
      pid: null, createdAt: new Date().toISOString(),
      guestVersion: seed.latestGuestVersion(profile), // a new VM already has every guest migration
    });
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  if (start) return startVm(name, by);
  return getVm(name);
}

function qemuArgs(vm, accel) {
  const args = [];
  if (vm.arch === 'x86_64') {
    args.push('-machine', `q35,accel=${accel}`);
  } else {
    const fw = P.uefiFirmware();
    if (!fw) throw new HttpError(500, 'no UEFI firmware found for aarch64; set VMCTL_UEFI or run `rocket doctor`');
    args.push('-machine', `virt,accel=${accel}`, '-bios', fw);
  }
  args.push(
    '-cpu', 'max',
    '-smp', String(vm.cpus),
    '-m', String(vm.memoryMB),
    '-drive', `file=${vm.disk},format=qcow2,if=virtio`,
    '-netdev',
    `user,id=net0,hostfwd=tcp:127.0.0.1:${vm.sshPort}-:22${vm.vncPort ? `,hostfwd=tcp:127.0.0.1:${vm.vncPort}-:5900` : ''}${vm.adbPort ? `,hostfwd=tcp:127.0.0.1:${vm.adbPort}-:5037` : ''}`,
    '-device', 'virtio-net-pci,netdev=net0',
    // cloud-init NoCloud: the guest fetches its seed from the host API via the 10.0.2.2 gateway.
    '-smbios', `type=1,serial=ds=nocloud-net;s=http://10.0.2.2:${vm.apiPort}/seed/${vm.name}/`,
    '-qmp', `tcp:127.0.0.1:${vm.qmpPort},server=on,wait=off`,
    '-display', 'none',
    '-monitor', 'none',
    // Explicit chardev form: the short "file:<path>" syntax breaks on Windows drive letters.
    '-chardev', `file,id=console0,path=${logPath(vm.name)}`,
    '-serial', 'chardev:console0',
    '-rtc', 'base=utc',
  );
  return args;
}

// Box starts run one at a time, so two concurrent starts cannot both pass the capacity check.
let boxStartQueue = Promise.resolve();
function serializeBoxStart(fn) {
  const run = boxStartQueue.then(fn, fn);
  boxStartQueue = run.catch(() => {});
  return run;
}

async function startVm(name, by = 'api') {
  const v = mustGet(name);
  if (v.provider === 'hetzner') return require('./cloud').start(name);
  if (v.kind !== 'box') return launchVm(name, by);
  return serializeBoxStart(async () => {
    const vm = mustGet(name);
    if (isRunning(vm)) throw new HttpError(409, `vm "${name}" is already running`);
    const running = listVms().filter((v) => v.kind === 'box' && v.running && v.name !== name);
    const err = boxCapacityError(running, vm.memoryMB, boxLimits());
    if (err) throw new HttpError(409, `cannot start box "${name}": ${err}`);
    return launchVm(name, by);
  });
}

async function launchVm(name, by = 'api') {
  const vm = mustGet(name);
  if (isRunning(vm)) throw new HttpError(409, `vm "${name}" is already running`);
  const qemu = P.findExe(`qemu-system-${vm.arch}`);
  if (!qemu) throw new HttpError(500, `qemu-system-${vm.arch} not found; run \`rocket doctor\``);

  // Try hardware acceleration first, then fall back to pure emulation if QEMU exits immediately.
  const accels = [...new Set([P.pickAccel(vm.arch, qemu), 'tcg'])];
  let lastErr = '';
  for (const accel of accels) {
    // QEMU's own messages go to qemu.log. Guest serial output goes to console.log via -chardev.
    // They must be different files: on Windows a handle passed as stdio blocks QEMU reopening the same file.
    fs.appendFileSync(qemuLogPath(name), `\n--- starting with accel=${accel} ---\n`);
    const fd = fs.openSync(qemuLogPath(name), 'a');
    const child = spawn(qemu, qemuArgs(vm, accel), {
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
    child.on('error', (e) => { lastErr = e.message; });
    child.unref();
    fs.closeSync(fd);
    await sleep(2000);
    if (child.pid && isAlive(child.pid)) {
      vm.pid = child.pid;
      vm.pidStartedAt = proc.processInfo(child.pid)?.startedAt ?? null;
      vm.accel = accel;
      recordStart(vm, by);
      writeVm(vm);
      // Guest migrations run in the background, after cloud-init. A failure is saved on the VM and retried next start.
      applyGuestMigrations(name).catch(() => {});
      return getVm(name);
    }
  }
  throw new HttpError(500, `qemu failed to start. ${lastErr}\nLast log lines:\n${tail(qemuLogPath(name), 15)}`);
}

async function stopVm(name, timeoutMs = 60000) {
  const vm = mustGet(name);
  if (vm.provider === 'hetzner') return require('./cloud').hibernate(name);
  if (!isRunning(vm)) {
    vm.pid = null;
    writeVm(vm);
    return getVm(name);
  }
  try {
    await qmp(vm.qmpPort, 'system_powerdown'); // ACPI shutdown: clean for the guest
  } catch {
    // guest not responding to QMP; fall through to kill
  }
  const end = Date.now() + timeoutMs;
  while (isRunning(vm) && Date.now() < end) await sleep(1000);
  if (isRunning(vm)) {
    try { process.kill(vm.pid); } catch { /* already gone */ }
    await sleep(1000);
  }
  vm.pid = null;
  writeVm(vm);
  return getVm(name);
}

async function removeVm(name) {
  const vm = mustGet(name);
  // A cloud box is deleted first. If that fails, the record stays, so the server is not left without a record.
  if (vm.provider === 'hetzner') await require('./cloud').remove(name);
  else if (isRunning(vm)) await stopVm(name, 30000);
  fs.rmSync(vmDir(name), { recursive: true, force: true });
  return { removed: vm.name };
}

// Local VMs use the host forward on 127.0.0.1. Cloud boxes use the public IP with the pinned host key.
function sshArgs(vm, command) {
  const t = sshTarget(vm);
  return [
    '-i', vm.keyPath,
    '-p', String(t.port),
    '-o', `StrictHostKeyChecking=${t.strict}`,
    '-o', `UserKnownHostsFile=${t.hostsFile}`, // local: NUL, since host keys change every VM
    '-o', 'LogLevel=ERROR',
    '-o', 'ConnectTimeout=10',
    '-o', 'BatchMode=yes',
    '-o', 'IdentitiesOnly=yes',
    `${vm.user}@${t.host}`,
    command,
  ];
}

function execIn(name, command, timeoutSec = 600) {
  const vm = mustGet(name);
  if (!isRunning(vm)) throw new HttpError(409, `vm "${name}" is not running`);
  const ssh = P.findExe('ssh');
  if (!ssh) throw new HttpError(500, 'ssh not found; run `rocket doctor`');
  if (vm.provider === 'hetzner') require('./cloud').touch(name); // activity keeps a cloud box from being hibernated
  return new Promise((resolve, reject) => {
    const child = spawn(ssh, sshArgs(vm, command), { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill(), timeoutSec * 1000);
    child.on('error', reject);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    });
  });
}

// Blocks until cloud-init has installed everything. A docker VM also needs Docker to answer; a box does not run Docker.
async function waitReady(name, timeoutSec = 600) {
  const end = Date.now() + timeoutSec * 1000;
  while (Date.now() < end) {
    const vm = mustGet(name);
    if (!isRunning(vm)) throw new HttpError(409, `vm "${name}" stopped before becoming ready; see ${logPath(name)}`);
    const noDocker = vm.kind === 'box' || Boolean(seed.PROFILES[vm.profile] && seed.PROFILES[vm.profile].noDocker);
    const check = noDocker ? 'test -f /var/lib/vmctl-ready' : 'test -f /var/lib/vmctl-ready && docker info >/dev/null 2>&1';
    const r = await execIn(name, check, 30).catch(() => null);
    if (r && r.exitCode === 0) return { name, ready: true, docker: !noDocker };
    await sleep(5000);
  }
  throw new HttpError(504, `vm "${name}" not ready after ${timeoutSec}s`);
}

// Runs the guest migrations this VM has not had yet (see seed.js). A failing script stops the list: the VM
// keeps running, guestUpdateError is saved, and the rest is retried on the next start.
async function applyGuestMigrations(name) {
  const start = readVm(name);
  if (!start) return;
  const pending = seed.pendingMigrations(start.profile, start.guestVersion);
  if (!pending.length) return;
  await waitReady(name, 900);
  // The script reads the login user from $1 (see migration1Script in seed.js). The user comes from the profile, not the VM record.
  const user = seed.PROFILES[start.profile].user;
  for (const m of pending) {
    const script = Buffer.from(m.script).toString('base64');
    const r = await execIn(name, `echo ${script} | base64 -d | sudo sh -s -- ${user}`, 600);
    const vm = readVm(name);
    if (!vm) return;
    if (r.exitCode !== 0) {
      vm.guestUpdateError = `migration ${m.version} failed (exit ${r.exitCode}): ${(r.stderr || r.stdout).trim().slice(-500)}`;
      writeVm(vm);
      return;
    }
    vm.guestVersion = m.version;
    delete vm.guestUpdateError;
    writeVm(vm);
  }
}

module.exports = {
  HttpError, validateName, readVm, writeVm, vmDir, listVms, getVm,
  create, startVm, stopVm, removeVm, execIn, waitReady, qmp, sshArgs, isRunning, startSource,
  boxLimits, boxCapacityError, BOX_OVERHEAD_MB,
};
