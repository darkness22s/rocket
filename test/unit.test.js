'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { userData, PROFILES } = require('../src/seed');
const { validateName } = require('../src/vm');
const { parse } = require('../src/cli');

test('names: lowercase, digits, dashes, 2-31 chars, leading letter', () => {
  assert.equal(validateName('build-box1'), true);
  assert.equal(validateName('a'), false);
  assert.equal(validateName('1box'), false);
  assert.equal(validateName('Has_Caps'), false);
  assert.equal(validateName('x'.repeat(32)), false);
  assert.equal(validateName(undefined), false);
});

test('user-data: installs the profile packages and authorises the ssh key', () => {
  const ud = userData({ name: 'box', profile: 'docker', sshPublicKey: 'ssh-ed25519 AAAA test' });
  assert.ok(ud.startsWith('#cloud-config'));
  assert.ok(ud.includes('ssh-ed25519 AAAA test'));
  for (const p of PROFILES.docker.packages) assert.ok(ud.includes(p), `missing ${p}`);
  assert.ok(ud.includes('/var/lib/vmctl-ready'));
});

test('android profile adds JDK and still includes docker', () => {
  const ud = userData({ name: 'droid', profile: 'android', sshPublicKey: 'k' });
  assert.ok(ud.includes('openjdk17-jdk'));
  assert.ok(ud.includes('docker'));
});

test('cli parser: flags, positionals and -- passthrough', () => {
  const a = parse(['box', '--cpus', '4', '--no-start']);
  assert.deepEqual(a.pos, ['box']);
  assert.equal(a.flags.cpus, '4');
  assert.equal(a.flags['no-start'], true);
  const b = parse(['box', '--', 'docker', 'ps', '-a']);
  assert.deepEqual(b.flags._rest, ['docker', 'ps', '-a']);
});

test('desktop user-data: X display, session bus, uinput access, CUA Driver install', () => {
  const ud = userData({ name: 'desk', profile: 'desktop', sshPublicKey: 'ssh-ed25519 AAAA desk' });
  assert.ok(ud.includes('ubuntu'));
  assert.ok(ud.includes('/etc/X11/xorg-vmctl.conf'));
  assert.ok(ud.includes('/run/vmctl/bus'));
  assert.ok(ud.includes('KERNEL=="uinput"'));
  assert.ok(ud.includes('usermod -aG docker,input ubuntu'));
  assert.ok(ud.includes('/usr/local/bin/vmctl-install-cua'));
  assert.ok(ud.includes('telemetry disable'));
});

test('desktop user-data: tint2 taskbar is installed, has its config, and runs as its own unit after the session', () => {
  const ud = userData({ name: 'desk', profile: 'desktop', sshPublicKey: 'k' });
  assert.ok(ud.includes(' tint2 '), 'tint2 must be in the apt package list');
  assert.ok(ud.includes('/etc/vmctl/desktop/tint2rc'));
  assert.ok(ud.includes('/etc/systemd/system/vmctl-taskbar.service'));
  assert.ok(ud.includes('ExecStart=/usr/bin/tint2 -c /home/ubuntu/.config/tint2/tint2rc'));
  assert.ok(ud.includes('Environment=DISPLAY=:0'));
  assert.ok(ud.includes('systemctl enable --now vmctl-taskbar.service'));
  // The session no longer starts tint2 itself, so there is exactly one taskbar.
  assert.ok(!ud.includes('tint2 & pcmanfm'));
});

test('checksums: bare-hash file (Alpine) and SUMS list (Ubuntu) both parse', () => {
  const { expectedHash } = require('../src/image');
  assert.equal(expectedHash('abc123\n', 'x.qcow2'), 'abc123');
  const sums = '04e8f2 *noble-server-cloudimg-amd64.img\nbeef  other.img\n';
  assert.equal(expectedHash(sums, 'noble-server-cloudimg-amd64.img'), '04e8f2');
  assert.equal(expectedHash(sums, 'missing.img'), null);
});

test('desktop user-data: the VNC password is written as a quoted string', () => {
  // A base64url password can be all digits; unquoted YAML would turn it into a number.
  const ud = userData({ name: 'desk', profile: 'desktop', sshPublicKey: 'k', vncPassword: '1234567890123456' });
  assert.ok(ud.includes('    content: "1234567890123456"'));
});

test('stats: ps and Get-Process CPU time formats parse to seconds', () => {
  const { parseCpuTime } = require('../src/stats');
  assert.equal(parseCpuTime('0:01.50'), 1.5);
  assert.equal(parseCpuTime('12:34:56'), 45296);
  assert.equal(parseCpuTime('1-02:00:00'), 93600);
  assert.equal(parseCpuTime('garbage'), null);
});

test('box profile: 2 vCPU, 2 GB defaults, no Docker, small GUI with a browser and a screen stream', () => {
  const { hasScreen } = require('../src/seed');
  assert.equal(PROFILES.box.kind, 'box');
  assert.equal(PROFILES.box.cpus, 2);
  assert.equal(PROFILES.box.memoryMB, 2048);
  assert.equal(hasScreen('box'), true);
  assert.equal(hasScreen('docker'), false);
  const ud = userData({ name: 'b1', profile: 'box', sshPublicKey: 'ssh-ed25519 AAAA box', vncPassword: 'vnc-test-pass' });
  assert.ok(ud.includes('ssh-ed25519 AAAA box'));
  assert.ok(ud.includes('openssh'));
  assert.ok(ud.includes('/var/lib/vmctl-ready'));
  assert.ok(!ud.includes('docker'));
  assert.ok(ud.includes('chromium'));
  assert.ok(ud.includes('/usr/local/bin/vmctl-browser'));
  assert.ok(ud.includes('x11vnc') && ud.includes('vmctl-vnc'));
  assert.ok(ud.includes('vnc-test-pass'));
});

test('box capacity: at most maxBoxes running, and the memory budget counts guest RAM plus overhead', () => {
  const { boxCapacityError, BOX_OVERHEAD_MB } = require('../src/vm');
  const box = (memoryMB) => ({ memoryMB });
  const nine = Array.from({ length: 9 }, () => box(512));
  const ten = Array.from({ length: 10 }, () => box(512));
  const roomy = { maxBoxes: 10, budgetMB: 100000 };

  assert.equal(boxCapacityError(nine, 512, roomy), null, 'the 10th box is allowed');
  assert.match(boxCapacityError(ten, 512, roomy), /allows 10/, 'the 11th box is refused by count');

  const oneBoxOfBudget = 512 + BOX_OVERHEAD_MB;
  assert.equal(boxCapacityError([], 512, { maxBoxes: 10, budgetMB: oneBoxOfBudget }), null);
  assert.match(
    boxCapacityError([box(512)], 512, { maxBoxes: 10, budgetMB: oneBoxOfBudget }),
    /memory budget exceeded/,
    'a second box does not fit the budget',
  );
});

test('box limits: 10 boxes and 80% of host RAM by default, both overridable by env', () => {
  const { boxLimits } = require('../src/vm');
  assert.deepEqual(boxLimits({}, 8192), { maxBoxes: 10, budgetMB: 6553 });
  assert.deepEqual(boxLimits({ VMCTL_BOX_MAX: '4', VMCTL_BOX_BUDGET_MB: '2000' }, 8192), { maxBoxes: 4, budgetMB: 2000 });
});

test('android-emu profile: Ubuntu base, nested KVM, no Docker, kind vm, emulator-sized defaults', () => {
  const p = PROFILES['android-emu'];
  assert.equal(p.base, 'ubuntu');
  assert.equal(p.kind, 'vm');
  assert.equal(p.requiresNestedKvm, true);
  assert.equal(p.noDocker, true);
  assert.equal(p.screen, true);
  assert.equal(p.cpus, 4);
  assert.equal(p.memoryMB, 8192);
  assert.equal(p.diskGB, 30);
  for (const pkg of ['openjdk-17-jre-headless', 'libpulse0', 'libnss3', 'libxcomposite1', 'libxcursor1', 'libgl1', 'unzip']) {
    assert.ok(p.packages.includes(pkg), `missing ${pkg}`);
  }
});

test('android-emu user-data: X display and VNC units, kvm access, ready marker, and no Docker or CUA', () => {
  const ud = userData({ name: 'droid', profile: 'android-emu', sshPublicKey: 'ssh-ed25519 AAAA droid', vncPassword: 'pw' });
  assert.ok(ud.startsWith('#cloud-config'));
  assert.ok(ud.includes('ssh-ed25519 AAAA droid'));
  assert.ok(ud.includes('/etc/systemd/system/vmctl-xorg.service'));
  assert.ok(ud.includes('/etc/systemd/system/vmctl-vnc.service'));
  assert.ok(ud.includes('usermod -aG kvm ubuntu'));
  assert.ok(ud.includes('/var/lib/vmctl-ready'));
  assert.ok(!ud.includes('docker.io'));
  assert.ok(!ud.includes('vmctl-install-cua'));
  assert.ok(!ud.includes('/opt/android-sdk/emulator'), 'the SDK must not be fetched before the licence is accepted');
});

test('nested KVM check returns a boolean and is false off Linux x86_64', () => {
  const P = require('../src/platform');
  assert.equal(typeof P.nestedKvm(), 'boolean');
  if (P.OS !== 'linux' || P.HOST_ARCH !== 'x86_64') assert.equal(P.nestedKvm(), false);
});

test('android-emu create is refused without nested KVM (400, before any download)', async () => {
  const P = require('../src/platform');
  const { create, HttpError } = require('../src/vm');
  if (P.nestedKvm()) return; // only meaningful on hosts without nested KVM
  await assert.rejects(create({ name: 'droid1', profile: 'android-emu' }), (e) => e instanceof HttpError && e.status === 400 && /nested KVM/.test(e.message));
});

// ---- cloud boxes (Hetzner). No network: fetch is stubbed where a call is made. ----

const fsMod = require('fs');
const osMod = require('os');
const pathMod = require('path');

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  const restore = () => { for (const k of Object.keys(saved)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
  return Promise.resolve().then(fn).finally(restore);
}

test('cloud limits: refuse above maxRunning, and when the projected month would exceed the budget', () => {
  const { limitError, DEFAULTS } = require('../src/cloud');
  const cfg = { ...DEFAULTS, maxRunning: 3, monthlyBudgetEUR: 20, maxHours: 8 };
  assert.match(limitError({ running: 3, billedEUR: 0, runningProjectedEUR: 0, costPerHour: 0.0059, cfg }), /maxRunning/);
  assert.equal(limitError({ running: 0, billedEUR: 0, runningProjectedEUR: 0, costPerHour: 0.0059, cfg }), null);
  assert.match(limitError({ running: 0, billedEUR: 19.99, runningProjectedEUR: 0, costPerHour: 0.5, cfg }), /monthlyBudgetEUR/);
});

test('cloud config: defaults when config.json is missing, and a bad value is rejected', async () => {
  const { cloudConfig, DEFAULTS } = require('../src/cloud');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'rocket-cfg-'));
  await withEnv({ VMCTL_HOME: dir }, () => {
    assert.deepEqual(cloudConfig(), DEFAULTS);
    fsMod.writeFileSync(pathMod.join(dir, 'config.json'), JSON.stringify({ cloud: { maxRunning: 0 } }));
    assert.throws(() => cloudConfig(), /positive number/);
  });
  fsMod.rmSync(dir, { recursive: true, force: true });
});

test('cloud user-data: pins the Rocket host key, installs Docker on Debian, and marks ready', () => {
  const { hetznerUserData } = require('../src/seed');
  const ud = hetznerUserData({
    name: 'c1',
    sshPublicKey: 'ssh-ed25519 AAAA user',
    hostKey: { private: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n', public: 'ssh-ed25519 BBBB rocket-host' },
  });
  assert.ok(ud.startsWith('#cloud-config'));
  assert.ok(ud.includes('ed25519_private: |'));
  assert.ok(ud.includes('    abc'));
  assert.ok(ud.includes('ed25519_public: ssh-ed25519 BBBB rocket-host'));
  assert.ok(ud.includes('docker.io'));
  assert.ok(ud.includes('/var/lib/vmctl-ready'));
});

test('cloud: credentials prefer HCLOUD_TOKEN over the file', async () => {
  const creds = require('../src/credentials');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'rocket-cred-'));
  await withEnv({ VMCTL_HOME: dir, HCLOUD_TOKEN: undefined }, () => {
    assert.equal(creds.hetznerToken(), null);
    creds.saveHetznerToken('file-token-0123456789');
    assert.equal(creds.hetznerToken(), 'file-token-0123456789');
  });
  await withEnv({ VMCTL_HOME: dir, HCLOUD_TOKEN: 'env-token-0123456789' }, () => {
    assert.equal(creds.hetznerToken(), 'env-token-0123456789');
  });
  fsMod.rmSync(dir, { recursive: true, force: true });
});

test('hetzner: price lookup reads the hourly gross price for the location, with the token in the header only', async () => {
  const hetzner = require('../src/providers/hetzner');
  const prevFetch = global.fetch;
  let seen = null;
  global.fetch = async (url, opts) => {
    seen = { url, auth: opts.headers.authorization };
    return { ok: true, status: 200, text: async () => JSON.stringify({ server_types: [{ name: 'cx22', prices: [{ location: 'fsn1', price_hourly: { gross: '0.0059' } }] }] }) };
  };
  try {
    await withEnv({ HCLOUD_TOKEN: 'test-token-0123456789' }, async () => {
      assert.equal(await hetzner.priceFor('cx22', 'fsn1'), 0.0059);
    });
    assert.match(seen.url, /\/server_types\?name=cx22$/);
    assert.equal(seen.auth, 'Bearer test-token-0123456789');
  } finally {
    global.fetch = prevFetch;
  }
});

test('cloud: only the docker profile is accepted on Hetzner for now (refused before any network call)', async () => {
  const cloud = require('../src/cloud');
  await assert.rejects(cloud.create({ name: 'c1', profile: 'box' }), (e) => e.status === 400);
});

test('taskbar look: 44 px panel, Rocket colours and icon sizes on desktop and box', () => {
  const { tint2Rc } = require('../src/seed');
  for (const profile of ['desktop', 'box']) {
    const rc = tint2Rc(profile);
    assert.ok(rc.includes('panel_size = 100% 44\n'), profile);
    assert.ok(rc.includes('background_color = #0A0A0A 100\n'), profile);
    assert.ok(rc.includes('background_color = #171717 100\n'), profile);
    assert.ok(rc.includes('background_color = #262626 100\n'), profile);
    assert.ok(rc.includes('launcher_icon_size = 28\n'), profile);
    assert.ok(rc.includes('launcher_padding = 8 4 8\n'), profile);
    assert.ok(rc.includes('task_padding = 8 4 8\n'), profile);
    assert.ok(rc.includes('task_font_color = #FFFFFF 100\n'), profile);
    assert.ok(rc.includes('task_iconified_font_color = #A3A3A3 100\n'), profile);
    for (const old of ['#1f2430', '#1e1e1e', '#2d3445', 'panel_size = 100% 36', 'launcher_icon_size = 24']) {
      assert.ok(!rc.includes(old), `${profile} still has ${old}`);
    }
  }
  assert.ok(tint2Rc('desktop').includes('launcher_item_app = /usr/local/share/applications/vmctl-files.desktop\n'));
  assert.ok(tint2Rc('box').includes('launcher_item_app = /usr/share/applications/vmctl-browser.desktop\n'));
  assert.ok(!tint2Rc('box').includes('vmctl-files'));
});

test('cloud-init writes the same taskbar file the migration does', () => {
  const { tint2Rc } = require('../src/seed');
  const indent = (text) => text.split('\n').map((l) => (l ? `      ${l}` : '')).join('\n');
  const desk = userData({ name: 'desk', profile: 'desktop', sshPublicKey: 'k' });
  const box = userData({ name: 'b1', profile: 'box', sshPublicKey: 'k', vncPassword: 'p' });
  assert.ok(desk.includes(indent(tint2Rc('desktop'))));
  assert.ok(box.includes(indent(tint2Rc('box'))));
});

test('migration 1: runs once for desktop and box, a missing guestVersion counts as 0', () => {
  const { pendingMigrations, latestGuestVersion } = require('../src/seed');
  assert.equal(latestGuestVersion('desktop'), 1);
  assert.equal(latestGuestVersion('box'), 1);
  assert.equal(latestGuestVersion('docker'), 0);
  assert.deepEqual(pendingMigrations('desktop', undefined).map((m) => m.version), [1]);
  assert.deepEqual(pendingMigrations('box', 0).map((m) => m.version), [1]);
  assert.deepEqual(pendingMigrations('desktop', 1), []);
  assert.deepEqual(pendingMigrations('docker', undefined), []);
});

test('migration 1 script: whole-file install with a sha256 check, a backup, and a tint2 reload; user comes from $1', () => {
  const { pendingMigrations, tint2Rc, sha256 } = require('../src/seed');
  // The rc is the heredoc body between its markers.
  const extractRc = (s) => {
    const marker = "<<'VMCTL_TINT2RC'\n";
    const from = s.indexOf(marker) + marker.length;
    const to = s.indexOf('\nVMCTL_TINT2RC\n', from);
    return s.slice(from, to + 1);
  };
  for (const profile of ['desktop', 'box']) {
    const [m] = pendingMigrations(profile, 0);
    const s = m.script;
    const rc = tint2Rc(profile);
    assert.ok(s.startsWith('#!/bin/sh\n'));
    assert.ok(s.includes('U="${1:?'), profile);
    assert.ok(!s.includes('/home/ubuntu') && !s.includes('/home/alpine'), `${profile} hardcodes a user`);
    assert.equal(extractRc(s), rc, profile);
    assert.ok(s.includes(`echo "${sha256(rc)}  $N" | sha256sum -c`), profile);
    assert.ok(s.includes(`echo "${sha256(rc)}  $T" | sha256sum -c`), profile);
    assert.ok(s.includes('cp -p "$T" "$T.bak-'), profile);
    assert.ok(s.includes('install -o "$U" -g "$U" -m 0644 "$N" "$T"'), profile);
    assert.ok(s.includes('pkill -USR1 tint2'), profile);
  }
});
