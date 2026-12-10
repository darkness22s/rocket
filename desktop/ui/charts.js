// Resource charts for the selected machine: CPU %, memory (host RSS of the QEMU process, against the
// machine's RAM) and disk read/write rates. Every value comes from the daemon's GET /vms/{name}/stats,
// polled every POLL_MS while the machine runs. Each chart keeps the last HISTORY samples and draws plain SVG.
//
// Network is not charted: QEMU's user-mode networking exposes no byte counters, so the daemon cannot report it.
// Colours are categorical slots 1 and 2 (--rc-1, --rc-2 in index.html), validated with the dataviz palette script.

const POLL_MS = 2000;
const HISTORY = 120;           // 4 minutes at 2 s
const H = 96;                  // svg height in px (matches .rc-svg in index.html)
// Left: its own column for the y-axis tick labels (the longest, "100.0 MB/s", is about 60 px at 11 px type).
// Right: a column for the direct end labels ("R 999 KB/s" is about 70 px), so they stay inside the card.
const PAD = { left: 64, right: 88, top: 8, bottom: 6 };
const LABEL_GAP = 13;          // minimum vertical distance between two end labels (one text line is 11 px)

const $ = (id) => document.getElementById(id);
const root = $('charts');
const charts = {
  cpu: { svg: $('rcCpu'), now: $('rcCpuNow') },
  mem: { svg: $('rcMem'), now: $('rcMemNow') },
  disk: { svg: $('rcDisk'), now: $('rcDiskNow') },
};
const note = $('rcNote');

let name = null;          // machine the charts show
let timer = null;         // poll interval; null while the machine is off or nothing is shown
let busy = false;         // a stats request is in flight
let fetchStats = null;    // () => Promise of the daemon's stats for `name`
let samples = [];         // { cpu, mem, r, w } per poll, oldest first
let memTotalMB = null;    // RAM given to the machine
let hoverIdx = null;      // sample under the pointer (shared time axis), or null

// Writes only when the value differs. Hover moves and idle polls often produce the same text or markup,
// and rewriting it anyway rebuilds nodes that the eye sees as flicker.
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

function pct(v) { return Math.round(v) + '%'; }

function fmtBytes(b) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)) + ' ' + units[i];
}
function fmtRate(b) { return b == null ? '–' : fmtBytes(b) + '/s'; }
function fmtMB(mb) { return mb == null ? '–' : fmtBytes(mb * 1048576); }

// Smallest "nice" value (1, 2, 5 or 10 times a power of 1024) at or above v, so the disk ticks read as round
// numbers in the same units fmtBytes prints.
function niceCeil(v) {
  if (!(v > 0)) return 1024;
  const unit = Math.pow(1024, Math.floor(Math.log(v) / Math.log(1024)));
  const f = v / unit;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * unit;
}

function maxOf(key) {
  let m = 0;
  for (const s of samples) if (s[key] != null && s[key] > m) m = s[key];
  return m;
}

// Draws one chart. `series` is [{ color, vals, label }]: vals align with samples (null = gap),
// label is the direct end label (optional). `max` is the top of the y scale; fmtTick formats ticks.
function drawChart(entry, series, max, fmtTick) {
  const width = Math.round(entry.svg.getBoundingClientRect().width);
  if (!width) return; // hidden or not laid out yet
  const viewBox = '0 0 ' + width + ' ' + H;
  if (entry.svg.getAttribute('viewBox') !== viewBox) entry.svg.setAttribute('viewBox', viewBox);
  const plotW = Math.max(20, width - PAD.left - PAD.right);
  const plotH = H - PAD.top - PAD.bottom;
  const base = PAD.top + plotH;
  const n = samples.length;
  // The samples always span the full plot width: the newest sits at the right edge and the oldest at the
  // left, so a young series is stretched across the card instead of bunched at the right.
  const span = Math.max(1, n - 1);
  const xAt = (i) => PAD.left + plotW - ((n - 1 - i) * plotW) / span;
  const yAt = (v) => PAD.top + plotH * (1 - Math.min(v, max) / max);

  const out = [];
  for (const frac of [0, 0.5, 1]) {
    const y = PAD.top + plotH * (1 - frac);
    out.push('<line class="rc-grid" x1="' + PAD.left + '" x2="' + (PAD.left + plotW) + '" y1="' + y + '" y2="' + y + '"/>');
    out.push('<text x="' + (PAD.left - 6) + '" y="' + (y + 3) + '" text-anchor="end">' + fmtTick(max * frac) + '</text>');
  }
  if (hoverIdx != null && hoverIdx < n) {
    const hx = xAt(hoverIdx).toFixed(1);
    out.push('<line class="rc-cross" x1="' + hx + '" x2="' + hx + '" y1="' + PAD.top + '" y2="' + base + '"/>');
  }

  const labels = [];
  for (const s of series) {
    // Split the values into runs of non-null points so a gap breaks the line instead of bridging it.
    const runs = [];
    let run = null;
    s.vals.forEach((v, i) => {
      if (v == null) { run = null; return; }
      if (!run) { run = []; runs.push(run); }
      run.push([xAt(i), yAt(v)]);
    });
    let line = '';
    let area = '';
    for (const pts of runs) {
      const d = pts.map((p, k) => (k ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join('');
      line += d;
      const first = pts[0];
      const last = pts[pts.length - 1];
      area += d + 'L' + last[0].toFixed(1) + ' ' + base + 'L' + first[0].toFixed(1) + ' ' + base + 'Z';
    }
    out.push('<g style="--c: ' + s.color + '">');
    if (area) out.push('<path class="rc-area" d="' + area + '"/>');
    if (line) out.push('<path class="rc-line" d="' + line + '"/>');
    const lastRun = runs[runs.length - 1];
    if (lastRun) {
      const [lx, ly] = lastRun[lastRun.length - 1];
      out.push('<circle class="rc-dot" cx="' + lx.toFixed(1) + '" cy="' + ly.toFixed(1) + '" r="4"/>');
      if (s.label) labels.push({ text: s.label, y: ly, color: s.color });
    }
    if (hoverIdx != null && s.vals[hoverIdx] != null && hoverIdx < n) {
      out.push('<circle class="rc-dot" cx="' + xAt(hoverIdx).toFixed(1) + '" cy="' + yAt(s.vals[hoverIdx]).toFixed(1) + '" r="3.5"/>');
    }
    out.push('</g>');
  }

  // Direct end labels, in the right column. A label sits level with its line's end, but never closer than
  // LABEL_GAP to the one above it, so labels near the baseline stack (one per line) instead of overlapping.
  // If the stack runs past the bottom, it is lifted back so every label stays inside the svg.
  labels.sort((a, b) => a.y - b.y);
  const lo = PAD.top + 6;
  const hi = H - 4;
  labels.forEach((l, k) => {
    l.y = Math.max(lo, Math.min(hi, l.y), k ? labels[k - 1].y + LABEL_GAP : lo);
  });
  const last = labels.length - 1;
  if (last >= 0 && labels[last].y > hi) {
    labels[last].y = hi;
    for (let k = last - 1; k >= 0; k--) labels[k].y = Math.min(labels[k].y, labels[k + 1].y - LABEL_GAP);
  }
  for (const l of labels) {
    out.push('<text class="rc-end" style="--c: ' + l.color + '" x="' + (PAD.left + plotW + 8) + '" y="' + (l.y + 3).toFixed(1) + '">' + l.text + '</text>');
  }
  const markup = out.join('');
  if (entry.markup !== markup) {
    entry.svg.innerHTML = markup;
    entry.markup = markup;
  }
}

function valueAt(key, idx) {
  const s = samples[idx];
  return s ? s[key] : null;
}

function drawAll() {
  if (!name) return;
  const n = samples.length;
  const idx = hoverIdx != null && hoverIdx < n ? hoverIdx : n - 1;
  const ago = hoverIdx != null && hoverIdx < n
    ? ' · ' + Math.round((n - 1 - hoverIdx) * POLL_MS / 1000) + ' s ago'
    : '';
  const col = (key) => samples.map((s) => s[key]);

  const cpu = valueAt('cpu', idx);
  drawChart(charts.cpu, [{ color: 'var(--rc-1)', vals: col('cpu'), label: cpu == null ? null : pct(cpu) }], 100, pct);
  setText(charts.cpu.now, (cpu == null ? '–' : pct(cpu)) + ago);

  const memMax = Math.max(memTotalMB || 0, maxOf('mem'), 1);
  const mem = valueAt('mem', idx);
  drawChart(charts.mem, [{ color: 'var(--rc-1)', vals: col('mem'), label: mem == null ? null : fmtMB(mem) }], memMax, fmtMB);
  setText(charts.mem.now, (mem == null ? '–' : fmtMB(mem)) + (memTotalMB ? ' of ' + fmtMB(memTotalMB) : '') + ago);

  const diskMax = niceCeil(Math.max(maxOf('r'), maxOf('w'), 1024)); // at least 1 KB/s so the scale has real ticks
  const r = valueAt('r', idx);
  const w = valueAt('w', idx);
  drawChart(charts.disk, [
    { color: 'var(--rc-1)', vals: col('r'), label: r == null ? null : 'R ' + fmtRate(r) },
    { color: 'var(--rc-2)', vals: col('w'), label: w == null ? null : 'W ' + fmtRate(w) },
  ], diskMax, fmtRate);
  setText(charts.disk.now, 'R ' + fmtRate(r) + '  W ' + fmtRate(w) + ago);
}

function setNote(msg, isErr) {
  setText(note, msg);
  note.classList.toggle('err', !!isErr);
}

function push(stats) {
  samples.push({
    cpu: stats.cpuPercent ?? null,
    mem: stats.memoryUsedMB ?? null,
    r: stats.diskReadBps ?? null,
    w: stats.diskWriteBps ?? null,
  });
  if (stats.memoryMB) memTotalMB = stats.memoryMB;
  if (samples.length > HISTORY) {
    samples.shift();
    if (hoverIdx != null) hoverIdx = Math.max(0, hoverIdx - 1);
  }
}

async function tick() {
  if (busy || !fetchStats) return;
  busy = true;
  const forName = name;
  try {
    const stats = await fetchStats();
    if (forName !== name) return; // the selection changed while the request was in flight
    if (stats.running === false) {
      setNote('Machine is off.', false);
    } else {
      push(stats);
      const ready = samples.some((s) => s.cpu != null);
      setNote(ready
        ? 'Sampled from the host every ' + POLL_MS / 1000 + ' s. Network is not measured: user-mode networking has no byte counters.'
        : 'Collecting samples…', false);
    }
    drawAll();
  } catch (e) {
    if (forName === name) setNote(e.message || String(e), true);
  } finally {
    busy = false;
  }
}

function stopTimer() {
  if (timer) clearInterval(timer);
  timer = null;
}

// Called by app.js on every render. `vmName` is the selected machine (null when none), `isRunning` its state,
// `fetch` returns the daemon's stats for it.
function update(vmName, isRunning, fetch) {
  if (!vmName) {
    stopTimer();
    name = null;
    samples = [];
    hoverIdx = null;
    root.hidden = true;
    return;
  }
  root.hidden = false;
  if (vmName !== name) {
    stopTimer();
    name = vmName;
    samples = [];
    memTotalMB = null;
    hoverIdx = null;
    drawAll();
  }
  fetchStats = fetch;
  if (!isRunning) {
    stopTimer();
    samples = [];
    setNote('Machine is off.', false);
    drawAll();
    return;
  }
  if (!timer) {
    setNote('Collecting samples…', false);
    timer = setInterval(tick, POLL_MS);
    tick();
  }
}

// Hovering any chart moves the cursor on all three, since they share the time axis.
function onPointerMove(e) {
  const n = samples.length;
  if (!n) return;
  const rect = e.currentTarget.getBoundingClientRect();
  // Inverse of xAt in drawChart: the newest sample is at the right edge of the plot.
  const plotW = Math.max(20, Math.round(rect.width) - PAD.left - PAD.right);
  const dx = e.clientX - rect.left - (PAD.left + plotW);
  const slot = (n - 1) + Math.round((dx * Math.max(1, n - 1)) / plotW);
  hoverIdx = Math.max(0, Math.min(n - 1, slot));
  drawAll();
}

function onPointerLeave() {
  hoverIdx = null;
  drawAll();
}

for (const entry of Object.values(charts)) {
  entry.svg.addEventListener('pointermove', onPointerMove);
  entry.svg.addEventListener('pointerleave', onPointerLeave);
}
new ResizeObserver(() => drawAll()).observe(root);

window.VmCharts = { update };
