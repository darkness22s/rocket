'use strict';
// Host proxy for agent sign-in (spec part 1, sections 1.4 and 1.7). The VM never holds a provider token. It sends
// plain HTTP with a proxySessionId to /rocket-agent/<agentId>/..., and this proxy replaces the auth header with the
// host-held token and forwards over HTTPS to the agent's API host. Each VM has its own loopback listener, because
// SLIRP hides every guest behind 10.0.2.15, so the port identifies the VM.
//
// Not in this module (spec part 2 owns them): allocating vm.proxyPort, the guest guestfwd, and the egress rules.
// Not in this module yet (spec part 1 sections 1.2, 1.5, 1.6): OAuth sign-in, token refresh, logout.

const http = require('http');
const https = require('https');
const { StoreError } = require('./agentStore');

const AGENT_PATH_RE = /^\/rocket-agent\/([a-z][a-z0-9-]{1,30})(\/.*)?$/;

// Hop-by-hop headers (RFC 9110 section 7.6.1) plus anything that carries credentials.
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-authorization',
]);
const GUEST_AUTH = new Set(['authorization', 'x-api-key', 'cookie', 'host']);
const UPSTREAM_AUTH = new Set(['set-cookie', 'set-cookie2', 'www-authenticate', 'proxy-authenticate', 'authorization', 'x-api-key']);

// The one place a guest session id can arrive: x-api-key, or Authorization: Bearer.
function sessionFromRequest(req) {
  const key = req.headers['x-api-key'];
  if (typeof key === 'string' && key) return key;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

// deps:
//   agents    {agentId: {apiHost, auth: 'x-api-key' | 'bearer'}}; apiHost is an exact DNS name, always HTTPS on 443.
//   store     from agentStore.createStore
//   accounts  from agentAccounts.createAccounts
//   sessions  from agentSessions.createSessions
//   log       receives {vm, agentId, path, status, latencyMs}. Never headers or bodies.
//   upstream  https.request-compatible function (tests inject a fake)
//   now       () => ms
function createAgentProxy({
  agents = {},
  store,
  accounts,
  sessions,
  log = () => {},
  upstream = https.request,
  now = () => Date.now(),
}) {
  // agentId -> tokens. Read from the OS store once, then reused. Dropped by forget() on sign-out.
  const cache = new Map();

  function tokensFor(agentId) {
    if (cache.has(agentId)) return cache.get(agentId);
    const tokens = store.get(agentId); // throws StoreError when the store is locked or denied
    if (tokens) cache.set(agentId, tokens);
    return tokens;
  }

  // Handles one guest request on the listener for `vm`. Returns nothing; always ends `res`.
  function handle(vm, req, res) {
    const started = now();
    const url = new URL(req.url, 'http://localhost');
    const done = (status, agentId = null) => {
      log({ vm, agentId, path: url.pathname, status, latencyMs: now() - started });
    };
    const reject = (status, error, agentId = null) => {
      done(status, agentId);
      sendJson(res, status, { error });
    };

    const m = AGENT_PATH_RE.exec(url.pathname);
    if (!m) return reject(404, 'rocket_agent_not_found');
    const agentId = m[1];
    const rest = m[2] || '/';
    const agent = Object.prototype.hasOwnProperty.call(agents, agentId) ? agents[agentId] : null;
    if (!agent) return reject(404, 'rocket_agent_not_found', agentId);

    // 1. The session id must be known (and not revoked).
    const raw = sessionFromRequest(req);
    const session = raw ? sessions.lookup(raw) : null;
    if (!session) return reject(401, 'rocket_agent_session_invalid', agentId);
    // The session must belong to this VM and this agent.
    if (session.vm !== vm || session.agentId !== agentId) return reject(403, 'rocket_agent_forbidden', agentId);

    // Account state comes from metadata, with no tokens in it.
    const account = accounts.get(agentId);
    if (!account || account.status === 'signed_out') return reject(401, 'rocket_agent_signed_out', agentId);
    if (account.status === 'reauth_required') return reject(401, 'rocket_agent_reauth_required', agentId);

    let tokens;
    try {
      tokens = tokensFor(agentId);
    } catch (e) {
      if (e instanceof StoreError) return reject(503, e.code, agentId);
      throw e;
    }
    if (!tokens || !tokens.accessToken) return reject(401, 'rocket_agent_signed_out', agentId);
    // Refresh is not in this part (spec 1.5), so an expired access token needs a new sign-in.
    if (tokens.expiresAt && Date.parse(tokens.expiresAt) <= now()) {
      return reject(401, 'rocket_agent_reauth_required', agentId);
    }

    // 2. Build the upstream request. Guest auth is stripped and the provider header is written from the host token.
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const key = name.toLowerCase();
      if (HOP_BY_HOP.has(key) || GUEST_AUTH.has(key)) continue;
      headers[key] = value;
    }
    headers.host = agent.apiHost;
    if (agent.auth === 'bearer') headers.authorization = `Bearer ${tokens.accessToken}`;
    else headers['x-api-key'] = tokens.accessToken;

    const upstreamReq = upstream({
      host: agent.apiHost,
      port: 443,
      method: req.method,
      path: rest + url.search,
      headers,
    }, (upstreamRes) => {
      const out = {};
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        const key = name.toLowerCase();
        if (HOP_BY_HOP.has(key) || UPSTREAM_AUTH.has(key)) continue;
        out[key] = value;
      }
      res.writeHead(upstreamRes.statusCode, out);
      upstreamRes.pipe(res);
      upstreamRes.on('end', () => done(upstreamRes.statusCode, agentId));
      upstreamRes.on('error', () => res.destroy());
    });

    upstreamReq.on('error', () => {
      done(502, agentId);
      if (!res.headersSent) sendJson(res, 502, { error: 'rocket_agent_upstream_error' });
      else res.destroy();
    });
    // If the guest hangs up, stop the upstream call too.
    res.on('close', () => { if (!res.writableFinished) upstreamReq.destroy(); });
    req.pipe(upstreamReq);
  }

  return { handle, forget: (agentId) => cache.delete(agentId) };
}

// One loopback listener per VM. The caller picks the port (part 2 allocates vm.proxyPort).
function createVmListeners(proxy) {
  const servers = new Map();
  return {
    start(vm, port) {
      if (servers.has(vm)) throw new Error(`proxy listener already running for ${vm}`);
      const server = http.createServer((req, res) => proxy.handle(vm, req, res));
      servers.set(vm, server);
      return new Promise((resolve, reject) => {
        server.once('error', (e) => { servers.delete(vm); reject(e); });
        server.listen(port, '127.0.0.1', () => resolve(server.address().port));
      });
    },
    // Closes the listener for one VM. Other VMs keep working.
    stop(vm) {
      const server = servers.get(vm);
      if (!server) return Promise.resolve(false);
      servers.delete(vm);
      return new Promise((resolve) => server.close(() => resolve(true)));
    },
    has: (vm) => servers.has(vm),
  };
}

module.exports = { createAgentProxy, createVmListeners, sessionFromRequest };
