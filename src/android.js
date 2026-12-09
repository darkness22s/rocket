'use strict';
// Android emulator for the android-emu profile: licence acceptance, SDK and AVD install, start, stop, status.
// The emulator runs inside the guest on its KVM (nested), shows on the guest's X display (Live screen),
// and the guest's adb server is forwarded to the host (vm.adbPort). See AGENTS.md, "Android emulator".

const fs = require('fs');
const path = require('path');
const P = require('./platform');
const vm = require('./vm');

const SDK = '/opt/android-sdk';
const AVD = 'rocket';
const IMAGE = 'system-images;android-34;google_apis;x86_64';
const CMDLINE_TOOLS_URL = 'https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip';
const TERMS_URL = 'https://developer.android.com/studio/terms';
const ADB = `${SDK}/platform-tools/adb`;
const PID_FILE = '$HOME/.vmctl-emulator.pid';

// ---------- licence (stored per data directory) ----------

function licenceFile() {
  return path.join(P.dataDir(), 'android-license.json');
}
function licenceAccepted() {
  return fs.existsSync(licenceFile());
}
function acceptLicence() {
  fs.mkdirSync(P.dataDir(), { recursive: true });
  fs.writeFileSync(licenceFile(), JSON.stringify({ accepted: true, acceptedAt: new Date().toISOString(), terms: TERMS_URL }, null, 2));
}

// ---------- guest scripts (sent base64-encoded, so no shell quoting is needed over ssh) ----------

// Downloads the command-line tools, accepts the SDK licences (only reached after the user accepted), installs
// platform-tools, the emulator and the image, then creates the AVD once. Idempotent.
const INSTALL_SDK = [
  'set -e',
  `SDK=${SDK}`,
  'if [ ! -x "$SDK/emulator/emulator" ]; then',
  '  cd /tmp',
  `  curl -fsSL -o cmdline-tools.zip ${CMDLINE_TOOLS_URL}`,
  '  rm -rf "$SDK/cmdline-tools" && mkdir -p "$SDK/cmdline-tools"',
  '  unzip -q -o cmdline-tools.zip -d "$SDK/cmdline-tools"',
  '  mv "$SDK/cmdline-tools/cmdline-tools" "$SDK/cmdline-tools/latest"',
  '  SM="$SDK/cmdline-tools/latest/bin/sdkmanager"',
  '  yes | "$SM" --sdk_root="$SDK" --licenses >/dev/null',
  `  "$SM" --sdk_root="$SDK" "platform-tools" "emulator" "${IMAGE}"`,
  'fi',
  `if [ ! -d "$HOME/.android/avd/${AVD}.avd" ]; then`,
  `  echo no | "$SDK/cmdline-tools/latest/bin/avdmanager" create avd -n ${AVD} -k "${IMAGE}" -d pixel_6 --force`,
  `  echo 'disk.dataPartition.size=4G' >> "$HOME/.android/avd/${AVD}.avd/config.ini"`,
  'fi',
  '',
].join('\n');

// Starts the adb server on all interfaces (so the host forward reaches it), then the emulator on the guest's X display.
const START_EMULATOR = [
  'set -e',
  `export ANDROID_HOME=${SDK} ANDROID_SDK_ROOT=${SDK} DISPLAY=:0`,
  `"${ADB}" -a -P 5037 start-server >/dev/null 2>&1 || true`,
  `P=$(cat ${PID_FILE} 2>/dev/null || true)`,
  'if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then exit 0; fi',
  `setsid nohup "${SDK}/emulator/emulator" -avd ${AVD} -gpu swiftshader_indirect -no-audio -no-boot-anim -no-snapshot-save > "$HOME/emulator.log" 2>&1 < /dev/null &`,
  `echo $! > ${PID_FILE}`,
  '',
].join('\n');

// Prints one word: running (sys.boot_completed is 1), booting (emulator process alive) or stopped.
const EMULATOR_STATE = [
  `B=$("${ADB}" shell getprop sys.boot_completed 2>/dev/null | tr -d '\\r' || true)`,
  `P=$(cat ${PID_FILE} 2>/dev/null || true)`,
  'if [ "$B" = 1 ]; then echo running',
  'elif [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then echo booting',
  'else echo stopped; fi',
  '',
].join('\n');

// Asks the emulator to quit through adb, waits up to 15 s, then stops the process.
const STOP_EMULATOR = [
  `"${ADB}" emu kill >/dev/null 2>&1 || true`,
  `P=$(cat ${PID_FILE} 2>/dev/null || true)`,
  'for i in $(seq 1 15); do [ -n "$P" ] && kill -0 "$P" 2>/dev/null || break; sleep 1; done',
  'if [ -n "$P" ] && kill -0 "$P" 2>/dev/null; then kill "$P" || true; sleep 2; fi',
  `rm -f ${PID_FILE}`,
  '',
].join('\n');

const b64 = (script) => `echo ${Buffer.from(script).toString('base64')} | base64 -d | sh`;

// ---------- helpers ----------

function requireAndroid(name) {
  const v = vm.readVm(name);
  if (!v) throw new vm.HttpError(404, `no such vm: ${name}`);
  if (v.profile !== 'android-emu') {
    throw new vm.HttpError(409, `vm "${name}" is not an Android machine. Create one with: rocket create ${name} --profile android-emu`);
  }
  return v;
}

function tailText(r) {
  return (r.stderr || r.stdout || '').trim().slice(-500);
}

async function guestState(name) {
  const r = await vm.execIn(name, b64(EMULATOR_STATE), 30).catch(() => null);
  if (!r || r.exitCode !== 0) return 'stopped';
  const word = r.stdout.trim().split(/\s+/).pop();
  return ['running', 'booting', 'stopped'].includes(word) ? word : 'stopped';
}

// ---------- commands ----------

async function status(name) {
  const v = requireAndroid(name);
  const base = { name, avd: AVD, image: IMAGE, adb: v.adbPort ? `127.0.0.1:${v.adbPort}` : null };
  if (!vm.getVm(name).running) return { ...base, state: 'stopped' };
  return { ...base, state: await guestState(name) };
}

// Installs the SDK on first use, then starts the emulator. Returns while the emulator is still booting;
// poll status until state is "running" (boot takes about 60-90 s under nested KVM).
async function start(name, { acceptLicense = false } = {}) {
  requireAndroid(name);
  if (acceptLicense === true) acceptLicence(); // the user accepted the terms in this request
  if (!licenceAccepted()) {
    throw new vm.HttpError(409, `the Android SDK licence must be accepted first: pass --accept-android-sdk-license (or {"acceptLicense": true}). Terms: ${TERMS_URL}`);
  }
  if (!P.nestedKvm()) {
    throw new vm.HttpError(400, 'the Android emulator needs nested KVM: a Linux x86_64 host with nested=1 (see rocket doctor)');
  }
  if (!vm.getVm(name).running) await vm.startVm(name);
  await vm.waitReady(name, 900);

  const install = await vm.execIn(name, b64(INSTALL_SDK), 1800);
  if (install.exitCode !== 0) {
    throw new vm.HttpError(500, `Android SDK install failed (exit ${install.exitCode}): ${tailText(install)}`);
  }
  const launch = await vm.execIn(name, b64(START_EMULATOR), 120);
  if (launch.exitCode !== 0) {
    throw new vm.HttpError(500, `emulator did not start (exit ${launch.exitCode}): ${tailText(launch)}`);
  }
  return status(name);
}

async function stop(name) {
  requireAndroid(name);
  if (vm.getVm(name).running) {
    const r = await vm.execIn(name, b64(STOP_EMULATOR), 60);
    if (r.exitCode !== 0) throw new vm.HttpError(500, `emulator stop failed (exit ${r.exitCode}): ${tailText(r)}`);
  }
  return status(name);
}

module.exports = { status, start, stop, acceptLicence, licenceAccepted, TERMS_URL };
