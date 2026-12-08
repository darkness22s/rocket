'use strict';
// Session recording. Reads frames from the desktop VM's VNC server (the same stream the live screen
// uses, see the /screen route in server.js) and pipes them into ffmpeg, which writes an H.264 MP4 on the
// host. One recording per VM. Nothing is installed or run inside the guest.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const P = require('./platform');
const vm = require('./vm');

const DEFAULT_FPS = 10;
const MAX_FPS = 30;
const FIRST_FRAME_TIMEOUT_MS = 15000;
const FFMPEG_EXIT_TIMEOUT_MS = 60000;

const FFMPEG_HINT = {
  win32: 'Install it with: winget install Gyan.FFmpeg (then open a new terminal).',
  darwin: 'Install it with: brew install ffmpeg',
  linux: 'Install it with: sudo apt install ffmpeg',
};

const active = new Map(); // vm name -> session

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Reads exact byte counts from a socket. Chunks wait in a queue, so a large frame is copied once.
class Reader {
  constructor(sock) {
    this.chunks = [];
    this.len = 0;
    this.error = null;
    this.ended = false;
    this.wake = null;
    sock.on('data', (d) => { this.chunks.push(d); this.len += d.length; this.notify(); });
    sock.on('error', (e) => { this.error = e; this.notify(); });
    sock.on('close', () => { this.ended = true; this.notify(); });
  }

  notify() {
    const w = this.wake;
    this.wake = null;
    if (w) w();
  }

  read(n) {
    return new Promise((resolve, reject) => {
      const attempt = () => {
        if (this.len >= n) return resolve(this.take(n));
        if (this.error) return reject(this.error);
        if (this.ended) return reject(new Error('screen stream closed'));
        this.wake = attempt;
      };
      attempt();
    });
  }

  take(n) {
    const out = [];
    let need = n;
    while (need > 0) {
      const c = this.chunks[0];
      if (c.length <= need) {
        out.push(c);
        this.chunks.shift();
        need -= c.length;
      } else {
        out.push(c.subarray(0, need));
        this.chunks[0] = c.subarray(need);
        need = 0;
      }
    }
    this.len -= n;
    return out.length === 1 ? out[0] : Buffer.concat(out, n);
  }
}

function reverseBits(b) {
  let r = 0;
  for (let i = 0; i < 8; i++) r = (r << 1) | ((b >> i) & 1);
  return r;
}

// VNC authentication: DES-encrypt the 16-byte challenge with the password (first 8 bytes, bits reversed
// per byte). Triple DES with the same 8-byte key three times equals single DES, and it is available in
// every OpenSSL build, unlike plain DES.
function vncResponse(challenge, password) {
  const k = Buffer.alloc(8);
  Buffer.from(password, 'utf8').copy(k, 0, 0, 8);
  for (let i = 0; i < 8; i++) k[i] = reverseBits(k[i]);
  const key = Buffer.concat([k, k, k]);
  const cipher = crypto.createCipheriv('des-ede3-ecb', key, null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

// Minimal RFB client: versions 3.3, 3.7 and 3.8, VNC password auth or none, one pixel format
// (32-bit, little-endian B,G,R,unused, which ffmpeg reads as bgr0) and Raw rectangles.
class VncScreen {
  constructor(port, password) {
    this.port = port;
    this.password = password;
    this.sock = null;
    this.rd = null;
    this.width = 0;
    this.height = 0;
    this.frame = null;
    this.updates = 0;
    this.closed = false;
    this.error = null;
    this.onClose = null;
  }

  async open() {
    this.sock = await new Promise((resolve, reject) => {
      const s = net.connect(this.port, '127.0.0.1', () => resolve(s));
      s.once('error', reject);
    });
    this.sock.setNoDelay(true);
    this.rd = new Reader(this.sock);
    await this.handshake();
    this.pump().catch((e) => this.close(e));
    return this;
  }

  async reason() {
    const len = (await this.rd.read(4)).readUInt32BE(0);
    return (await this.rd.read(len)).toString('utf8');
  }

  async handshake() {
    const { rd, sock } = this;
    const version = (await rd.read(12)).toString('latin1');
    const m = /^RFB 003\.(\d{3})\n$/.exec(version);
    if (!m) throw new Error('the screen stream is not a VNC server');
    const minor = Number(m[1]);
    const agreed = minor >= 8 ? 8 : minor >= 7 ? 7 : 3;
    sock.write(`RFB 003.00${agreed}\n`);

    let type;
    if (agreed === 3) {
      type = (await rd.read(4)).readUInt32BE(0);
      if (type === 0) throw new Error(`VNC refused the connection: ${await this.reason()}`);
    } else {
      const count = (await rd.read(1))[0];
      if (count === 0) throw new Error(`VNC refused the connection: ${await this.reason()}`);
      const types = [...(await rd.read(count))];
      if (types.includes(2)) type = 2;
      else if (types.includes(1)) type = 1;
      else throw new Error(`no supported VNC security type (server offers ${types.join(', ')})`);
      sock.write(Buffer.from([type]));
    }
    if (type === 2) {
      if (!this.password) throw new Error('the desktop needs a VNC password to read its screen');
      sock.write(vncResponse(await rd.read(16), this.password));
    } else if (type !== 1) {
      throw new Error(`unsupported VNC security type ${type}`);
    }
    if (type === 2 || agreed >= 7) {
      if ((await rd.read(4)).readUInt32BE(0) !== 0) {
        throw new Error(`VNC authentication failed${agreed >= 8 ? `: ${await this.reason()}` : ''}`);
      }
    }

    sock.write(Buffer.from([1])); // ClientInit, shared: the live view can stay open alongside
    const init = await rd.read(24); // ServerInit: width, height, pixel format, name length
    this.width = init.readUInt16BE(0);
    this.height = init.readUInt16BE(2);
    const nameLen = init.readUInt32BE(20);
    if (nameLen) await rd.read(nameLen);
    if (!this.width || !this.height) throw new Error('the desktop reports an empty screen');

    const pf = Buffer.alloc(20); // SetPixelFormat: type, 3 padding, 16-byte format
    pf[0] = 0;
    pf[4] = 32; // bits per pixel
    pf[5] = 24; // depth
    pf[6] = 0; // little-endian
    pf[7] = 1; // true colour
    pf.writeUInt16BE(255, 8);
    pf.writeUInt16BE(255, 10);
    pf.writeUInt16BE(255, 12);
    pf[14] = 16; // red shift
    pf[15] = 8; // green shift
    pf[16] = 0; // blue shift
    sock.write(pf);

    const enc = Buffer.alloc(8); // SetEncodings: Raw only
    enc[0] = 2;
    enc.writeUInt16BE(1, 2);
    enc.writeInt32BE(0, 4);
    sock.write(enc);

    this.frame = Buffer.alloc(this.width * this.height * 4);
    this.requestUpdate(false);
  }

  requestUpdate(incremental) {
    const r = Buffer.alloc(10); // FramebufferUpdateRequest over the whole screen
    r[0] = 3;
    r[1] = incremental ? 1 : 0;
    r.writeUInt16BE(this.width, 6);
    r.writeUInt16BE(this.height, 8);
    this.sock.write(r);
  }

  async pump() {
    const { rd } = this;
    for (;;) {
      const type = (await rd.read(1))[0];
      if (type === 0) { // FramebufferUpdate
        const n = (await rd.read(3)).readUInt16BE(1);
        for (let i = 0; i < n; i++) {
          const r = await rd.read(12);
          const x = r.readUInt16BE(0);
          const y = r.readUInt16BE(2);
          const w = r.readUInt16BE(4);
          const h = r.readUInt16BE(6);
          const enc = r.readInt32BE(8);
          if (enc !== 0) throw new Error(`the desktop sent unexpected encoding ${enc}`);
          const px = await rd.read(w * h * 4);
          if (x + w > this.width || y + h > this.height) throw new Error('screen update is outside the screen');
          const stride = w * 4;
          for (let row = 0; row < h; row++) {
            px.copy(this.frame, ((y + row) * this.width + x) * 4, row * stride, (row + 1) * stride);
          }
        }
        this.updates++;
        this.requestUpdate(true);
      } else if (type === 1) { // SetColourMapEntries
        const h = await rd.read(5);
        await rd.read(h.readUInt16BE(3) * 6);
      } else if (type === 2) { // Bell
        // nothing to do
      } else if (type === 3) { // ServerCutText
        await rd.read(3);
        const len = (await rd.read(4)).readUInt32BE(0);
        await rd.read(len);
      } else {
        throw new Error(`the desktop sent unknown message type ${type}`);
      }
    }
  }

  close(err) {
    if (this.closed) return;
    this.closed = true;
    this.error = err || null;
    if (this.sock) this.sock.destroy();
    if (this.onClose) this.onClose(err);
  }
}

function outputPath(file) {
  const p = path.resolve(file);
  return path.extname(p).toLowerCase() === '.mp4' ? p : `${p}.mp4`;
}

function waitForExit(session, ms) {
  return new Promise((resolve) => {
    if (session.exited) return resolve(session.exitCode);
    const t = setTimeout(() => resolve(undefined), ms);
    session.proc.once('exit', (code) => {
      clearTimeout(t);
      resolve(code);
    });
  });
}

// Stops the timer and the screen, and closes ffmpeg's input so the MP4 is finalized.
function finish(session, reason) {
  if (session.ended) return;
  session.ended = reason;
  clearInterval(session.timer);
  session.screen.close();
  if (!session.exited) session.proc.stdin.end();
}

async function start(name, opts = {}) {
  const v = vm.readVm(name);
  if (!v) throw new vm.HttpError(404, `no such vm: ${name}`);
  if (!vm.getVm(name).running) throw new vm.HttpError(409, `vm "${name}" is not running`);
  if (v.profile !== 'desktop' || !v.vncPort) {
    throw new vm.HttpError(409, 'recording needs a desktop machine (rocket create <name> --profile desktop)');
  }
  if (active.has(name)) {
    throw new vm.HttpError(409, `vm "${name}" is already recording to ${active.get(name).out}. Stop it first.`);
  }
  if (typeof opts.out !== 'string' || !opts.out.trim()) {
    throw new vm.HttpError(400, 'body needs {"out": "<file.mp4>"}');
  }
  const fps = opts.fps === undefined ? DEFAULT_FPS : Number(opts.fps);
  if (!Number.isInteger(fps) || fps < 1 || fps > MAX_FPS) {
    throw new vm.HttpError(400, `fps must be an integer from 1 to ${MAX_FPS}`);
  }
  const ffmpeg = P.findExe('ffmpeg');
  if (!ffmpeg) throw new vm.HttpError(500, `ffmpeg not found. ${FFMPEG_HINT[P.OS] || ''}`);

  const out = outputPath(opts.out);
  fs.mkdirSync(path.dirname(out), { recursive: true });

  const screen = new VncScreen(v.vncPort, v.vncPassword);
  try {
    await screen.open();
    const end = Date.now() + FIRST_FRAME_TIMEOUT_MS;
    while (screen.updates === 0) {
      if (screen.closed) throw screen.error || new Error('screen stream closed');
      if (Date.now() > end) throw new Error('no frame arrived in time');
      await sleep(50);
    }
  } catch (e) {
    screen.close();
    throw new vm.HttpError(502, `could not read the desktop screen: ${e.message}`);
  }

  const { width, height } = screen;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'bgr0', '-video_size', `${width}x${height}`, '-framerate', String(fps),
    '-i', 'pipe:0',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', // yuv420p needs even dimensions
    '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    out,
  ];
  const proc = spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  const session = {
    name, out, fps, width, height, screen, proc,
    frames: 0, dropped: 0, startedAt: Date.now(), stderr: '',
    exited: false, exitCode: null, ended: null, timer: null, stopping: false,
  };
  proc.stderr.on('data', (d) => { if (session.stderr.length < 4000) session.stderr += d; });
  proc.stdin.on('error', () => {}); // EPIPE after ffmpeg exits; the exit handler reports it
  proc.on('error', (e) => { session.ended = session.ended || `ffmpeg: ${e.message}`; });
  proc.on('exit', (code) => {
    session.exited = true;
    session.exitCode = code;
    if (!session.stopping) finish(session, `ffmpeg exited early (code ${code}): ${session.stderr.trim()}`);
  });
  screen.onClose = (err) => {
    if (!session.stopping) finish(session, `screen stream closed: ${err ? err.message : 'unknown'}`);
  };

  session.timer = setInterval(() => {
    if (session.ended || session.stopping) return;
    const stdin = proc.stdin;
    if (stdin.destroyed || stdin.writableNeedDrain) { session.dropped++; return; }
    stdin.write(Buffer.from(screen.frame)); // copy: the screen keeps updating while ffmpeg reads
    session.frames++;
  }, 1000 / fps);

  active.set(name, session);
  await sleep(300); // give ffmpeg a moment to reject its arguments or the output path
  if (session.ended) {
    discard(session);
    throw new vm.HttpError(500, `recording did not start: ${session.ended}`);
  }
  return {
    recording: true, vm: name, file: out, fps, width, height,
    startedAt: new Date(session.startedAt).toISOString(),
  };
}

function discard(session) {
  clearInterval(session.timer);
  session.stopping = true;
  session.screen.close();
  if (!session.exited) session.proc.kill();
  if (active.get(session.name) === session) active.delete(session.name);
}

const round1 = (x) => Math.round(x * 10) / 10;

async function stop(name) {
  const session = active.get(name);
  if (!session) throw new vm.HttpError(409, `vm "${name}" is not recording`);
  active.delete(name);
  session.stopping = true;
  clearInterval(session.timer);
  session.screen.close();
  if (!session.exited) session.proc.stdin.end();

  const code = await waitForExit(session, FFMPEG_EXIT_TIMEOUT_MS);
  if (code === undefined) {
    session.proc.kill();
    throw new vm.HttpError(500, `ffmpeg did not finish ${session.out} within ${FFMPEG_EXIT_TIMEOUT_MS / 1000}s`);
  }
  const size = fs.existsSync(session.out) ? fs.statSync(session.out).size : 0;
  if (code !== 0 || size === 0) {
    throw new vm.HttpError(500, `recording failed (ffmpeg exit ${code}): ${session.stderr.trim() || 'no output'}`);
  }
  return {
    recording: false,
    vm: name,
    file: session.out,
    bytes: size,
    fps: session.fps,
    frames: session.frames,
    droppedFrames: session.dropped,
    durationSec: round1(session.frames / session.fps),
    wallClockSec: round1((Date.now() - session.startedAt) / 1000),
    ...(session.ended ? { warning: `the recording ended before stop was called: ${session.ended}` } : {}),
  };
}

// Used before a VM stops, is removed, or the daemon exits, so every MP4 is finalized.
async function stopIfActive(name) {
  if (!active.has(name)) return null;
  try {
    return await stop(name);
  } catch (e) {
    console.error(JSON.stringify({ error: `recording of ${name} did not finish cleanly: ${e.message}` }));
    return null;
  }
}

async function stopAll() {
  await Promise.all([...active.keys()].map((n) => stopIfActive(n)));
}

module.exports = { start, stop, stopIfActive, stopAll, vncResponse };
