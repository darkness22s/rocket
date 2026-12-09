'use strict';
// Cloud boxes (Hetzner): the box record in vm.json, cost limits, lifecycle and the reaper. Design: cloud/DESIGN.md.
// vm.js sends work here for vm.provider === "hetzner". This file loads vm.js lazily from vm.js's side, so no cycle at load time.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const P = require('./platform');
const seed = require('./seed');
const creds = require('./credentials');
const hetzner = require('./providers/hetzner');
const vm = require('./vm');

const HOUR = 60 * 60 * 1000;
const REAP_EVERY_MS = 5 * 60 * 1000;
const DEFAULTS = { maxRunning: 3, monthlyBudgetEUR: 20, idleMinutes: 30, maxHours: 8 };

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// Settings: <dataDir>/config.json, section "cloud". Missing keys use the defaults.
function cloudConfig() {
  const f = path.join(P.dataDir(), 'config.json');
  let user = {};
  if (fs.existsSync(f)) {
    try { user = JSON.parse(fs.readFileSync(f, 'utf8')).cloud || {}; } catch { throw fail(500, `${f} is not valid JSON`); }
  }
  const cfg = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) {
    if (user[k] === undefined) continue;
    const n = Number(user[k]);
    if (!Number.isFinite(n) || n <= 0) throw fail(500, `cloud.${k} in config.json must be a positive number`);
    cfg[k] = n;
  }
  return cfg;
}

const monthKey = (now) => new Date(now).toISOString().slice(0, 7);
const iso = (ms) => new Date(ms).toISOString();

// Pure: returns the reason one more box cannot start, or null. The caller supplies the facts.
// running: cloud boxes running now, not counting this one. billedEUR: spend billed this month.
// runningProjectedEUR: each running box at its full maxHours. The new box is projected at its full maxHours too.
function limitError({ running, billedEUR, runningProjectedEUR, costPerHour, cfg }) {
  if (running + 1 > cfg.maxRunning) {
    return `${running} cloud boxes are running; cloud.maxRunning is ${cfg.maxRunning}`;
  }
  const projected = billedEUR + runningProjectedEUR + costPerHour * cfg.maxHours;
  if (projected > cfg.monthlyBudgetEUR) {
    return `projected spend ${projected.toFixed(2)} EUR would exceed cloud.monthlyBudgetEUR ${cfg.monthlyBudgetEUR} EUR`;
  }
  return null;
}

function checkLimits(name, costPerHour, now = Date.now()) {
  const cfg = cloudConfig();
  const month = monthKey(now);
  let billedEUR = 0;
  let running = 0;
  let runningProjectedEUR = 0;
  for (const v of vm.listVms()) {
    if (v.provider !== 'hetzner' || !v.remote || v.name === name) continue;
    if (v.remote.spentMonth === month) billedEUR += v.remote.spentEUR || 0;
    if (v.remote.serverId) {
      running += 1;
      runningProjectedEUR += (v.remote.costPerHour || 0) * cfg.maxHours;
    }
  }
  const err = limitError({ running, billedEUR, runningProjectedEUR, costPerHour, cfg });
  if (err) throw fail(409, `cannot start "${name}": ${err}`);
}

// ---------- keys ----------
// The user key authorises ssh. The host key is made here and installed by cloud-init, then pinned in known_hosts
// (wildcard host, because the IP changes after hibernation). Nothing trusts the first connection.

function keygen(args) {
  const ssh = P.findExe('ssh-keygen');
  if (!ssh) throw fail(500, 'ssh-keygen not found; run `rocket doctor`');
  const r = spawnSync(ssh, args, { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw fail(500, `ssh-keygen failed: ${(r.stderr || '').trim()}`);
}

function makeKeys(dir, name) {
  keygen(['-q', '-t', 'ed25519', '-N', '', '-C', `vmctl-${name}`, '-f', path.join(dir, 'id_ed25519')]);
  keygen(['-q', '-t', 'ed25519', '-N', '', '-C', 'rocket-host', '-f', path.join(dir, 'host_ed25519')]);
  const hostPub = fs.readFileSync(path.join(dir, 'host_ed25519.pub'), 'utf8').trim();
  fs.writeFileSync(path.join(dir, 'known_hosts'), `* ${hostPub}\n`);
  return fs.readFileSync(path.join(dir, 'id_ed25519.pub'), 'utf8').trim();
}

function userDataFor(name, sshPublicKey) {
  const dir = vm.vmDir(name);
  return seed.hetznerUserData({
    name,
    sshPublicKey,
    hostKey: {
      private: fs.readFileSync(path.join(dir, 'host_ed25519'), 'utf8'),
      public: fs.readFileSync(path.join(dir, 'host_ed25519.pub'), 'utf8').trim(),
    },
  });
}

// ---------- record ----------

function save(name, patch) {
  const v = vm.readVm(name);
  if (!v) return;
  v.remote = { ...v.remote, ...patch };
  vm.writeVm(v);
}

function mustCloud(name) {
  const v = vm.readVm(name);
  if (!v) throw fail(404, `no such vm: ${name}`);
  if (v.provider !== 'hetzner' || !v.remote) throw fail(409, `vm "${name}" is not a cloud box`);
  return v;
}

// Creates the server (from the base image on first start, from the snapshot after hibernation), records its id
// before waiting for it to boot, so a timeout never leaves a billed server with no record.
async function launch(name) {
  const v = mustCloud(name);
  const r = v.remote;
  const cfg = cloudConfig();
  const server = r.snapshotId
    ? await hetzner.createServer(name, { region: r.region, serverType: r.serverType, image: r.snapshotId })
    : await hetzner.createServer(name, { region: r.region, serverType: r.serverType, userData: userDataFor(name, v.sshPublicKey) });
  save(name, { serverId: server.id, ip: null, state: 'booting' });

  const running = await hetzner.waitServer(server.id, (s) => s.status === 'running');
  const now = Date.now();
  save(name, {
    ip: hetzner.ipOf(running),
    state: 'running',
    startedAt: iso(now),
    deadline: iso(now + cfg.maxHours * HOUR),
    lastActivity: iso(now),
    snapshotId: null,
  });
  // The box is already up, so a failed snapshot cleanup must not fail the start. The snapshot is billed until removed.
  if (r.snapshotId) await hetzner.deleteImage(r.snapshotId).catch(() => {});
}

async function create({ name, profile, region = 'fsn1', serverType = 'cx22', start = true }) {
  if (profile !== 'docker') throw fail(400, 'cloud boxes support the docker profile in this version');
  if (typeof region !== 'string' || typeof serverType !== 'string') throw fail(400, 'region and size must be strings');
  if (!creds.hetznerToken()) throw fail(401, 'no Hetzner token: set HCLOUD_TOKEN or run `rocket cloud login hetzner`');

  const dir = vm.vmDir(name);
  fs.mkdirSync(dir, { recursive: true });
  let written = false;
  try {
    const costPerHour = await hetzner.priceFor(serverType, region);
    if (start) checkLimits(name, costPerHour);
    const sshPublicKey = makeKeys(dir, name);
    const now = Date.now();
    vm.writeVm({
      name, profile, kind: 'vm', provider: 'hetzner', base: hetzner.IMAGE, user: 'root', arch: P.HOST_ARCH,
      keyPath: path.join(dir, 'id_ed25519'), sshPublicKey, sshPort: null, qmpPort: null, vncPort: null,
      pid: null, createdAt: iso(now), guestVersion: 0,
      remote: {
        region, serverType, costPerHour, serverId: null, ip: null, snapshotId: null,
        startedAt: null, deadline: null, lastActivity: iso(now), spentEUR: 0, spentMonth: monthKey(now), state: 'new',
      },
    });
    written = true;
    if (start) await launch(name);
    return vm.getVm(name);
  } catch (e) {
    // Remove the server if one was recorded, so nothing is left billing. Then the local files.
    const v = written ? vm.readVm(name) : null;
    if (v && v.remote && (v.remote.serverId || v.remote.snapshotId)) await hetzner.remove(v.remote).catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

async function start(name) {
  const v = mustCloud(name);
  if (v.remote.serverId) throw fail(409, `vm "${name}" is already running`);
  checkLimits(name, v.remote.costPerHour);
  await launch(name);
  return vm.getVm(name);
}

// Stopping a cloud box hibernates it: poweroff, snapshot, delete the server. Billing stops; the disk is kept.
async function hibernate(name) {
  const v = mustCloud(name);
  if (!v.remote.serverId) return vm.getVm(name);
  const r = v.remote;
  const after = await hetzner.hibernate(name, r);
  const now = Date.now();
  const hours = r.startedAt ? (now - Date.parse(r.startedAt)) / HOUR : 0;
  const month = monthKey(now);
  const billed = r.spentMonth === month ? r.spentEUR || 0 : 0;
  save(name, {
    ...after,
    state: 'hibernated',
    startedAt: null,
    deadline: null,
    spentEUR: billed + hours * (r.costPerHour || 0),
    spentMonth: month,
  });
  return vm.getVm(name);
}

async function remove(name) {
  const v = mustCloud(name);
  await hetzner.remove(v.remote);
}

// Any API call or exec counts as activity, so an idle box is hibernated after cloud.idleMinutes.
function touch(name) {
  const v = vm.readVm(name);
  if (v && v.remote && v.remote.serverId) save(name, { lastActivity: iso(Date.now()) });
}

// ---------- reaper ----------

// Hibernates running boxes that are past their deadline or idle. Runs on serve start and every 5 minutes.
async function reap(now = Date.now()) {
  const idleMs = cloudConfig().idleMinutes * 60 * 1000;
  for (const v of vm.listVms()) {
    if (v.provider !== 'hetzner' || !v.remote || !v.remote.serverId) continue;
    const overdue = v.remote.deadline && now > Date.parse(v.remote.deadline);
    const idle = now - Date.parse(v.remote.lastActivity) > idleMs;
    if (!overdue && !idle) continue;
    console.error(JSON.stringify({ reaper: v.name, action: 'hibernate', reason: overdue ? 'past deadline' : 'idle' }));
    await hibernate(v.name).catch((e) => console.error(JSON.stringify({ reaper: v.name, error: e.message })));
  }
}

// Servers labelled rocket=1 that no local record points at. Reported only: the record may be mid-update, and
// deleting a server can lose its data. The owner decides.
async function reportOrphans() {
  if (!creds.hetznerToken()) return;
  const known = new Set(vm.listVms().filter((v) => v.remote && v.remote.serverId).map((v) => v.remote.serverId));
  for (const s of await hetzner.listRocketServers()) {
    if (!known.has(s.id)) console.error(JSON.stringify({ reaper: 'orphan', serverId: s.id, box: s.box, action: 'reported only' }));
  }
}

function startReaper() {
  const run = () => reap()
    .then(reportOrphans)
    .catch((e) => console.error(JSON.stringify({ reaper: 'error', error: e.message })));
  run();
  setInterval(run, REAP_EVERY_MS).unref();
}

// ---------- login ----------

async function login(token) {
  const t = typeof token === 'string' ? token.trim() : '';
  if (t.length < 16) throw fail(400, 'a Hetzner API token is required (Cloud Console > project > Security > API tokens)');
  await hetzner.verifyToken(t);
  creds.saveHetznerToken(t);
  return { provider: 'hetzner', saved: true, file: creds.credentialsFile() }; // the token is never echoed
}

module.exports = {
  create, start, stop: hibernate, hibernate, remove, touch, reap, reportOrphans, startReaper, login,
  limitError, cloudConfig, DEFAULTS,
};
