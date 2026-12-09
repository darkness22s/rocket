'use strict';
// Everything that differs between Windows, Linux and macOS lives here.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const OS = process.platform; // 'win32' | 'linux' | 'darwin'
const HOST_ARCH = process.arch === 'arm64' ? 'aarch64' : 'x86_64';

// Where Rocket keeps images, VM disks, keys and the API token. The folder keeps the name "vmctl" so existing VMs still work.
function dataDir() {
  if (process.env.VMCTL_HOME) return process.env.VMCTL_HOME;
  if (OS === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'vmctl');
  }
  if (OS === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'vmctl');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'vmctl');
}

// Find an executable: VMCTL_QEMU_DIR, then PATH, then the usual install dirs per OS.
function findExe(base) {
  const file = OS === 'win32' ? `${base}.exe` : base;
  const dirs = [process.env.VMCTL_QEMU_DIR, ...(process.env.PATH || '').split(path.delimiter)];
  if (OS === 'win32') {
    dirs.push('C:\\Program Files\\qemu', 'C:\\Program Files (x86)\\qemu', 'C:\\Windows\\System32\\OpenSSH');
  } else if (OS === 'darwin') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  } else {
    dirs.push('/usr/bin', '/usr/local/bin');
  }
  for (const dir of dirs) {
    if (!dir) continue;
    const p = path.join(dir, file);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function canUse(p) {
  try {
    fs.accessSync(p, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// Hardware acceleration: WHPX on Windows, KVM on Linux, HVF on macOS, TCG (pure emulation) otherwise.
// Cross-architecture guests always use TCG.
function pickAccel(guestArch, qemu) {
  if (process.env.VMCTL_ACCEL) return process.env.VMCTL_ACCEL;
  if (guestArch !== HOST_ARCH) return 'tcg';
  let want = 'tcg';
  if (OS === 'win32') want = 'whpx';
  else if (OS === 'darwin') want = 'hvf';
  else if (fs.existsSync('/dev/kvm') && canUse('/dev/kvm')) want = 'kvm';
  if (want === 'tcg' || !qemu) return 'tcg';
  // Bounded and with stdin closed: a probe must never hang `rocket doctor`.
  const help = spawnSync(qemu, ['-accel', 'help'], {
    encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  }).stdout || '';
  return help.split(/\s+/).includes(want) ? want : 'tcg';
}

// aarch64 guests need a UEFI firmware image. x86_64 uses QEMU's built-in SeaBIOS.
function uefiFirmware() {
  if (process.env.VMCTL_UEFI) return process.env.VMCTL_UEFI;
  const qemu = findExe('qemu-system-aarch64');
  const candidates = [];
  if (qemu) {
    const dir = path.dirname(qemu);
    candidates.push(path.join(dir, 'share', 'edk2-aarch64-code.fd'));
    candidates.push(path.join(dir, '..', 'share', 'qemu', 'edk2-aarch64-code.fd'));
  }
  if (OS === 'darwin') {
    candidates.push('/opt/homebrew/share/qemu/edk2-aarch64-code.fd', '/usr/local/share/qemu/edk2-aarch64-code.fd');
  } else if (OS === 'linux') {
    candidates.push('/usr/share/AAVMF/AAVMF_CODE.fd', '/usr/share/qemu-efi-aarch64/QEMU_EFI.fd', '/usr/share/edk2/aarch64/QEMU_EFI.fd');
  }
  return candidates.find((p) => fs.existsSync(p)) || null;
}

// Nested virtualisation: the Android emulator runs inside the guest and needs KVM there. Only a Linux x86_64
// host with /dev/kvm and kvm_intel/kvm_amd nested=1 passes this through (QEMU does not on WHPX or HVF).
function nestedKvm() {
  if (OS !== 'linux' || HOST_ARCH !== 'x86_64') return false;
  if (!fs.existsSync('/dev/kvm') || !canUse('/dev/kvm')) return false;
  for (const mod of ['kvm_intel', 'kvm_amd']) {
    const f = `/sys/module/${mod}/parameters/nested`;
    if (fs.existsSync(f) && /^(Y|1)/i.test(fs.readFileSync(f, 'utf8').trim())) return true;
  }
  return false;
}

module.exports = { OS, HOST_ARCH, dataDir, findExe, pickAccel, uefiFirmware, nestedKvm };
