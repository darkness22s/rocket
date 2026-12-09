'use strict';
// Local HTTP API used by the CLI and by agents. Binds to 127.0.0.1 only.
// All /vms routes need "Authorization: Bearer <token>"; the token lives in <dataDir>/token.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const P = require('./platform');
const vm = require('./vm');
const seed = require('./seed');
const gui = require('./gui');
const wsProxy = require('./wsProxy');
const stats = require('./stats');
const record = require('./record');
const transfer = require('./transfer');
const android = require('./android');

// Webview origins used by the Rocket desktop app (Tauri on Windows uses http://tauri.localhost).
const ALLOWED_ORIGINS = new Set(['tauri://localhost', 'http://tauri.localhost']);

function ensureToken() {
  fs.mkdirSync(P.dataDir(), { recursive: true });
  const f = path.join(P.dataDir(), 'token');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(f, 'utf8').trim();
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body, null, 2));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('error', reject);
    req.on('end', () => {
      if (!data.trim()) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new vm.HttpError(400, 'request body must be JSON'));
      }
    });
  });
}

function startServer(port) {
  const token = ensureToken();
  const server = http.createServer(async (req, res) => {
    // CORS only for the desktop app's webview origins. Any other origin gets no CORS headers.
    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Rocket-Source');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      const [root, name, action, sub] = url.pathname.split('/').filter(Boolean);

      // Guest-facing: cloud-init fetches its seed here on first boot. No token (guests cannot know it).
      if (root === 'seed' && req.method === 'GET' && name) {
        const v = vm.readVm(name);
        if (!v) return send(res, 404, { error: 'unknown vm' });
        if (action === 'user-data') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          return res.end(seed.userData(v));
        }
        if (action === 'meta-data') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          return res.end(`instance-id: ${v.name}\nlocal-hostname: ${v.name}\n`);
        }
        return send(res, 404, { error: 'not found' });
      }

      if (root === 'health' && req.method === 'GET') {
        return send(res, 200, { ok: true, os: P.OS, arch: P.HOST_ARCH, dataDir: P.dataDir() });
      }

      if (req.headers.authorization !== `Bearer ${token}`) {
        return send(res, 401, {
          error: `unauthorized. Send header "Authorization: Bearer <contents of ${path.join(P.dataDir(), 'token')}>"`,
        });
      }

      // Desktop app exit: stop every running VM cleanly, reply, then end the daemon.
      if (root === 'shutdown' && req.method === 'POST') {
        await record.stopAll();
        const running = vm.listVms().filter((v) => v.running).map((v) => v.name);
        const results = await Promise.allSettled(running.map((n) => vm.stopVm(n)));
        const failed = running.filter((_, i) => results[i].status === 'rejected');
        send(res, 200, { stopped: running, failed });
        res.on('finish', () => setTimeout(() => process.exit(0), 100));
        return;
      }

      if (root !== 'vms') return send(res, 404, { error: 'not found' });

      // File upload: the raw file is the request body, streamed straight into the VM. Not JSON, so it is handled before readBody.
      // ?to=<remote path> (a folder ends in "/" or is "~"), ?name=<file name, needed for folders>.
      if (name && action === 'files' && req.method === 'POST') {
        const to = url.searchParams.get('to') || '~/';
        return send(res, 200, await transfer.uploadStream(name, req, to, url.searchParams.get('name') || ''));
      }

      const body = req.method === 'POST' ? await readBody(req) : {};

      // Cloud boxes (Hetzner) have no local QEMU, QMP, VNC or GUI bridge yet. Say so instead of failing oddly.
      if (name && ['gui', 'record', 'stats', 'screen-info'].includes(action)) {
        const target = vm.readVm(name);
        if (target && target.provider === 'hetzner') {
          return send(res, 409, { error: 'not available for cloud boxes yet: live screen, GUI, recording and stats need a local VM' });
        }
      }

      // Session recording (see record.js). Works on desktop machines only: it reads the same VNC stream as the live screen.
      if (name && action === 'record' && req.method === 'POST') {
        if (sub === 'start') return send(res, 200, await record.start(name, body));
        if (sub === 'stop') return send(res, 200, await record.stop(name));
        return send(res, 404, { error: 'record routes: POST /vms/{name}/record/start, POST /vms/{name}/record/stop' });
      }

      if (name && action === 'stats' && req.method === 'GET') {
        return send(res, 200, await stats.sample(name));
      }

      if (name && action === 'screen-info' && req.method === 'GET') {
        const v = vm.readVm(name);
        if (!v) return send(res, 404, { error: 'unknown vm' });
        if (!seed.hasScreen(v.profile) || !v.vncPort) {
          return send(res, 409, { error: 'the live screen needs a desktop or box machine (rocket create <name> --profile desktop, or --profile box)' });
        }
        return send(res, 200, { vncPort: v.vncPort, vncPassword: v.vncPassword });
      }

      if (name && action === 'gui') {
        if (req.method === 'GET' && sub === 'tools') return send(res, 200, await gui.listTools(name));
        if (req.method === 'POST' && sub === 'call') return send(res, 200, await gui.callTool(name, body.tool, body.args));
        return send(res, 404, { error: 'gui routes: GET /vms/{name}/gui/tools, POST /vms/{name}/gui/call' });
      }

      // Android emulator (android-emu profile, see android.js).
      if (name && action === 'android') {
        if (req.method === 'GET' && !sub) return send(res, 200, await android.status(name));
        if (req.method === 'POST' && sub === 'start') return send(res, 200, await android.start(name, { acceptLicense: body.acceptLicense === true }));
        if (req.method === 'POST' && sub === 'stop') return send(res, 200, await android.stop(name));
        return send(res, 404, { error: 'android routes: GET /vms/{name}/android, POST /vms/{name}/android/start, POST /vms/{name}/android/stop' });
      }

      if (!name) {
        if (req.method === 'GET') return send(res, 200, vm.listVms());
        if (req.method === 'POST') return send(res, 201, await vm.create(body, port, vm.startSource(req.headers['x-rocket-source'])));
      } else if (!action) {
        if (req.method === 'GET') return send(res, 200, vm.getVm(name));
        if (req.method === 'DELETE') {
          await record.stopIfActive(name);
          return send(res, 200, await vm.removeVm(name));
        }
      } else if (req.method === 'POST') {
        if (action === 'start') return send(res, 200, await vm.startVm(name, vm.startSource(req.headers['x-rocket-source'])));
        if (action === 'stop') {
          await record.stopIfActive(name); // finalize the MP4 before the screen goes away
          return send(res, 200, await vm.stopVm(name));
        }
        if (action === 'wait') {
          const timeout = Number(url.searchParams.get('timeout') || 600);
          return send(res, 200, await vm.waitReady(name, timeout));
        }
        if (action === 'exec') {
          if (typeof body.command !== 'string' || !body.command.trim()) {
            return send(res, 400, { error: 'body needs {"command": "..."}' });
          }
          return send(res, 200, await vm.execIn(name, body.command, body.timeoutSec));
        }
      }
      return send(res, 404, { error: 'no such route' });
    } catch (e) {
      send(res, e.status || 500, { error: e.message });
    }
  });

  server.timeout = 0;        // creating a VM can take minutes (first image download)
  server.requestTimeout = 0;
  // Live screen: a WebSocket that relays the desktop VM's VNC stream. Browsers cannot set headers on
  // WebSocket connections, so the daemon token is passed as ?token= and checked here.
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url, 'http://localhost');
    const [root, name, action] = url.pathname.split('/').filter(Boolean);
    const origin = req.headers.origin;
    if (root !== 'vms' || action !== 'screen' || (origin && !ALLOWED_ORIGINS.has(origin))) return socket.destroy();
    if (url.searchParams.get('token') !== token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    const info = vm.listVms().find((x) => x.name === name);
    if (!info || !info.running || !info.vncPort || !seed.hasScreen(info.profile)) {
      socket.write('HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n');
      return socket.destroy();
    }
    if (!wsProxy.completeHandshake(req, socket)) return socket.destroy();
    wsProxy.relayToTcp(socket, head, '127.0.0.1', info.vncPort);
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(JSON.stringify({ listening: `http://127.0.0.1:${port}`, dataDir: P.dataDir(), tokenFile: path.join(P.dataDir(), 'token') }));
    require('./cloud').startReaper(); // hibernates idle or overdue cloud boxes; runs now and every 5 minutes
  });
  server.on('error', (e) => {
    console.error(JSON.stringify({ error: e.code === 'EADDRINUSE' ? `port ${port} is already in use (is rocket serve already running?)` : e.message }));
    process.exit(1);
  });
  return server;
}

module.exports = { startServer };
