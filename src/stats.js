'use strict';
// Resource usage for one VM, measured on the host. The guest has no agent, so the numbers describe the
// QEMU process: its CPU time and resident memory, plus disk I/O from QEMU's block statistics (QMP).
// QEMU's user-mode networking exposes no byte counters, so network usage is not reported.
// Rates (% CPU, bytes/s) are computed between two consecutive samples of the same VM.

const { spawn } = require('child_process');
const vm = require('./vm');

const previous = new Map(); // vm name -> { t, cpuSec, diskRead, diskWrite }

// Parses ps CPU time: "[[dd-]hh:]mm:ss[.ff]" (procps on Linux, BSD ps on macOS).
function parseCpuTime(text) {
  const m = String(text).trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const [, days = 0, hours = 0, minutes, seconds] = m;
  return Number(days) * 86400 + Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
}

// Returns { cpuSec, rssBytes } for a host process.
function runCapture(exe, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true });
    let out = '';
    const timer = setTimeout(() => child.kill(), 5000);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out.trim());
      else reject(new Error(`${exe} exited with ${code}`));
    });
  });
}

async function processStats(pid) {
  if (process.platform === 'win32') {
    const script =
      `$p = Get-Process -Id ${Number(pid)} -ErrorAction Stop; ` +
      '[string]::Format([Globalization.CultureInfo]::InvariantCulture, "{0} {1}", ' +
      '$p.TotalProcessorTime.TotalSeconds, $p.WorkingSet64)';
    const out = await runCapture('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
    const [cpu, rss] = out.split(/\s+/).map(Number);
    if (!Number.isFinite(cpu) || !Number.isFinite(rss)) throw new Error('unexpected Get-Process output');
    return { cpuSec: cpu, rssBytes: rss };
  }
  const out = await runCapture('ps', ['-o', 'rss=,time=', '-p', String(Number(pid))]);
  const [rssKB, time] = out.split(/\s+/);
  const cpuSec = parseCpuTime(time);
  if (!Number.isFinite(Number(rssKB)) || cpuSec === null) throw new Error('unexpected ps output');
  return { cpuSec, rssBytes: Number(rssKB) * 1024 };
}

// Sums QEMU block device counters over QMP.
async function diskStats(qmpPort) {
  const reply = await vm.qmp(qmpPort, 'query-blockstats');
  let read = 0;
  let write = 0;
  for (const dev of reply.return || []) {
    read += Number(dev.stats?.rd_bytes || 0);
    write += Number(dev.stats?.wr_bytes || 0);
  }
  return { read, write };
}

const round = (n, digits = 1) => (n === null || n === undefined ? null : Number(n.toFixed(digits)));

async function sample(name) {
  const info = vm.getVm(name); // 404 if unknown
  if (!info.running) {
    previous.delete(name);
    return { name, running: false };
  }
  const now = Date.now();
  const proc = await processStats(info.pid).catch(() => null);
  const disk = info.qmpPort ? await diskStats(info.qmpPort).catch(() => null) : null;
  const prev = previous.get(name);
  const dt = prev ? (now - prev.t) / 1000 : 0;

  let cpuPercent = null;
  let diskReadBps = null;
  let diskWriteBps = null;
  if (dt > 0 && proc && prev.cpuSec !== undefined) {
    // Share of the VM's allocated vCPUs, capped at 100.
    cpuPercent = Math.min(100, Math.max(0, ((proc.cpuSec - prev.cpuSec) / dt / info.cpus) * 100));
  }
  if (dt > 0 && disk && prev.diskRead !== undefined) {
    // Counters are reset when QEMU restarts; a negative delta means there is no usable rate.
    if (disk.read >= prev.diskRead) diskReadBps = (disk.read - prev.diskRead) / dt;
    if (disk.write >= prev.diskWrite) diskWriteBps = (disk.write - prev.diskWrite) / dt;
  }
  previous.set(name, {
    t: now,
    cpuSec: proc ? proc.cpuSec : undefined,
    diskRead: disk ? disk.read : undefined,
    diskWrite: disk ? disk.write : undefined,
  });

  return {
    name,
    running: true,
    at: new Date(now).toISOString(),
    cpus: info.cpus,
    memoryMB: info.memoryMB,
    cpuPercent: round(cpuPercent),
    memoryUsedMB: proc ? round(proc.rssBytes / 1048576) : null,
    diskReadBps: round(diskReadBps, 0),
    diskWriteBps: round(diskWriteBps, 0),
  };
}

module.exports = { sample, parseCpuTime };
