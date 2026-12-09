'use strict';
// Process identity for VM pids. A pid alone is not enough: pids get reused, so a stopped VM could look
// "running" because an unrelated process took its pid. A VM counts as running only when the pid is alive,
// its start time matches the one recorded at launch, and the image is a qemu-system binary.

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const P = require('./platform');

const QEMU_IMAGE_RE = /^qemu-system/i;

// "Wed Dec  9 20:11:00 2026 /usr/bin/qemu-system-x86_64" (macOS `ps -o lstart= -o comm=`)
function parsePsLine(out) {
  const m = /^\s*(\w{3} \w{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.+?)\s*$/.exec(out || '');
  return m ? { startedAt: m[1], image: path.basename(m[2]) } : null;
}

// Field 22 of /proc/<pid>/stat is the start time in clock ticks since boot. Only the part after the
// ")" that closes the command name is split, so spaces inside the name do not shift the fields.
function parseProcStat(stat) {
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return rest[19] || null; // rest[0] is field 3 (state), so field 22 is index 19
}

// Returns {startedAt, image} for a live pid, or null when the process is gone or cannot be read.
function processInfo(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return null;
  try {
    if (P.OS === 'linux') {
      const startedAt = parseProcStat(fs.readFileSync(`/proc/${n}/stat`, 'utf8'));
      const image = fs.readFileSync(`/proc/${n}/comm`, 'utf8').trim();
      return startedAt ? { startedAt, image } : null;
    }
    if (P.OS === 'darwin') {
      const r = spawnSync('ps', ['-o', 'lstart=', '-o', 'comm=', '-p', String(n)], { encoding: 'utf8' });
      return parsePsLine(r.stdout);
    }
    if (P.OS === 'win32') {
      const script =
        `$p = Get-Process -Id ${n} -ErrorAction SilentlyContinue; ` +
        `if ($p) { $p.StartTime.ToUniversalTime().ToString('o') + '|' + $p.ProcessName }`;
      const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const [startedAt, image] = (r.stdout || '').trim().split('|');
      return startedAt && image ? { startedAt, image } : null;
    }
  } catch {
    // unreadable or gone
  }
  return null;
}

// True when a process info record is the qemu process recorded at launch.
function isRecordedQemu(info, startedAt) {
  return Boolean(info) && info.startedAt === startedAt && QEMU_IMAGE_RE.test(info.image);
}

module.exports = { processInfo, isRecordedQemu, parsePsLine, parseProcStat, QEMU_IMAGE_RE };
