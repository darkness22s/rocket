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
