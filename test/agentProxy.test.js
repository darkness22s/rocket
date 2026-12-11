'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { PassThrough, Readable } = require('stream');
const { createStore, StoreError, targetFor, CRED_MAX_BLOB_BYTES } = require('../src/agentStore');
const { createAccounts } = require('../src/agentAccounts');
const { createSessions, hashSession } = require('../src/agentSessions');
const { createAgentProxy, createVmListeners } = require('../src/agentProxy');

// In-memory stand-in for the OS credential store.
function memoryBackend() {
  const map = new Map();
  return {
    map,
    read: (t) => (map.has(t) ? map.get(t) : null),
    write: (t, text) => map.set(t, text),
    remove: (t) => map.delete(t),
  };
}

// Fake HTTPS upstream: records what the proxy sent and answers with a canned response.
function fakeUpstream(calls, { status = 200, headers = {}, body = '{"ok":true}' } = {}) {
  return (opts, cb) => {
    const reqStream = new PassThrough();
    const chunks = [];
    reqStream.on('data', (c) => chunks.push(c));
    reqStream.on('end', () => {
      calls.push({ opts, body: Buffer.concat(chunks).toString() });
      const resStream = Readable.from([body]);
      resStream.statusCode = status;
      resStream.headers = headers;
      cb(resStream);
    });
    return reqStream;
  };
}

function guest(port, { method = 'POST', path: urlPath, headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

async function setup({ agents, upstreamOpts } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rocket-agent-test-'));
  const backend = memoryBackend();
  const store = createStore({ backend });
  const accounts = createAccounts({ file: path.join(dir, 'agent-accounts.json') });
  const sessions = createSessions({ file: path.join(dir, 'proxy-sessions.json') });
  const logs = [];
  const calls = [];
  const proxy = createAgentProxy({
    agents: agents || { claude: { apiHost: 'api.example.test', auth: 'x-api-key' } },
    store,
    accounts,
    sessions,
    log: (e) => logs.push(e),
    upstream: fakeUpstream(calls, upstreamOpts),
  });
  const listeners = createVmListeners(proxy);
  const port = await listeners.start('build1', 0);
  const cleanup = async () => {
    await listeners.stop('build1');
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { dir, backend, store, accounts, sessions, logs, calls, port, cleanup };
}

const HOST_TOKEN = 'sk-host-secret-value';

async function signedIn(ctx, agentId = 'claude', extra = {}) {
  ctx.store.put(agentId, { accessToken: HOST_TOKEN, refreshToken: 'rt-secret', expiresAt: null, scopes: ['x'], ...extra });
  ctx.accounts.set(agentId, { status: 'signed_in', accountLabel: 'test account' });
  return ctx.sessions.issue('build1', agentId);
}

// ---- 1.1 credential store ----

test('store: put, get and remove one agent entry under rocket-agent:<agentId>', () => {
  const backend = memoryBackend();
  const store = createStore({ backend });
  assert.equal(store.get('claude'), null);
  store.put('claude', { accessToken: 'a', refreshToken: 'r', expiresAt: '2030-01-01T00:00:00Z', scopes: ['s'] });
  assert.ok(backend.map.has('rocket-agent:claude'));
  assert.deepEqual(store.get('claude'), { accessToken: 'a', refreshToken: 'r', expiresAt: '2030-01-01T00:00:00Z', scopes: ['s'] });
  store.remove('claude');
  store.remove('claude'); // idempotent
  assert.equal(store.get('claude'), null);
});

test('store: refuses a blob over the 2,560-byte CredWrite limit', () => {
  const store = createStore({ backend: memoryBackend() });
  assert.equal(CRED_MAX_BLOB_BYTES, 2560);
  assert.throws(
    () => store.put('claude', { accessToken: 'x'.repeat(2600), refreshToken: 'r', expiresAt: null, scopes: [] }),
    (e) => e instanceof StoreError && e.code === 'rocket_agent_store_unavailable',
  );
});

test('store: a failing backend surfaces rocket_agent_store_unavailable (no file fallback)', () => {
  const fail = () => { throw new StoreError('locked'); };
  const store = createStore({ backend: { read: fail, write: fail, remove: fail } });
  assert.throws(() => store.get('claude'), { code: 'rocket_agent_store_unavailable' });
  assert.throws(() => store.put('claude', { accessToken: 'a' }), { code: 'rocket_agent_store_unavailable' });
});

test('store: agentId must be a safe slug', () => {
  assert.equal(targetFor('claude'), 'rocket-agent:claude');
  assert.throws(() => targetFor('../etc'));
  assert.throws(() => targetFor('Claude'));
});

// ---- 1.1 metadata file ----

test('accounts: metadata file holds no token', () => {
  const ctx = { dir: fs.mkdtempSync(path.join(os.tmpdir(), 'rocket-acc-')) };
  try {
    const accounts = createAccounts({ file: path.join(ctx.dir, 'agent-accounts.json') });
    accounts.set('claude', { status: 'signed_in', expiresAt: '2030-01-01T00:00:00Z', accountLabel: 'me' });
    const text = fs.readFileSync(path.join(ctx.dir, 'agent-accounts.json'), 'utf8');
    assert.ok(!/accessToken|refreshToken|sk-/.test(text));
    assert.deepEqual(accounts.get('claude'), { agentId: 'claude', status: 'signed_in', expiresAt: '2030-01-01T00:00:00Z', accountLabel: 'me' });
    assert.throws(() => accounts.set('claude', { status: 'signed_in', accessToken: 'x' }));
    assert.throws(() => accounts.set('claude', { status: 'nope' }));
  } finally {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  }
});

// ---- 1.1 session hashes ----

test('sessions: only the SHA-256 hash is stored; revoke removes one VM only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rocket-sess-'));
  try {
    const file = path.join(dir, 'proxy-sessions.json');
    const sessions = createSessions({ file });
    const a = sessions.issue('build1', 'claude');
    const b = sessions.issue('build2', 'claude');
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(!text.includes(a) && !text.includes(b));
    assert.ok(text.includes(hashSession(a)));
    assert.deepEqual(sessions.lookup(a).vm, 'build1');
    assert.equal(sessions.lookup('not-a-session'), null);
    assert.equal(sessions.revokeVm('build1'), 1);
    assert.equal(sessions.lookup(a), null);
    assert.ok(sessions.lookup(b));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 1.4 host proxy ----

test('proxy: overwrites the guest auth with the host token and forwards over HTTPS', async () => {
  const ctx = await setup({ upstreamOpts: { headers: { 'content-type': 'application/json', 'set-cookie': 'x=1', 'www-authenticate': 'Basic' } } });
  try {
    const sid = await signedIn(ctx);
    const res = await guest(ctx.port, {
      path: '/rocket-agent/claude/v1/messages?beta=1',
      headers: {
        'x-api-key': sid,
        authorization: 'Bearer guest-supplied-junk',
        cookie: 'a=b',
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
      },
      body: '{"hello":1}',
    });
    assert.equal(res.status, 200);
    assert.equal(res.body, '{"ok":true}');
    assert.equal(res.headers['set-cookie'], undefined);
    assert.equal(res.headers['www-authenticate'], undefined);

    assert.equal(ctx.calls.length, 1);
    const { opts, body } = ctx.calls[0];
    assert.equal(opts.host, 'api.example.test');
    assert.equal(opts.port, 443);
    assert.equal(opts.path, '/v1/messages?beta=1');
    assert.equal(opts.headers['x-api-key'], HOST_TOKEN);
    assert.equal(opts.headers.authorization, undefined);
    assert.equal(opts.headers.cookie, undefined);
    assert.equal(opts.headers.host, 'api.example.test');
    assert.equal(opts.headers['anthropic-version'], '2023-06-01');
    assert.equal(body, '{"hello":1}');
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: bearer-style agents get Authorization: Bearer from the host', async () => {
  const ctx = await setup({ agents: { codex: { apiHost: 'api.example.test', auth: 'bearer' } } });
  try {
    const sid = await signedIn(ctx, 'codex');
    const res = await guest(ctx.port, { path: '/rocket-agent/codex/v1/x', headers: { authorization: `Bearer ${sid}` }, body: '' });
    assert.equal(res.status, 200);
    assert.equal(ctx.calls[0].opts.headers.authorization, `Bearer ${HOST_TOKEN}`);
    assert.equal(ctx.calls[0].opts.headers['x-api-key'], undefined);
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: log lines carry VM, agent, path and status, never headers or bodies', async () => {
  const ctx = await setup();
  try {
    const sid = await signedIn(ctx);
    await guest(ctx.port, { path: '/rocket-agent/claude/v1/messages?secret=1', headers: { 'x-api-key': sid }, body: 'payload' });
    assert.equal(ctx.logs.length, 1);
    const entry = ctx.logs[0];
    assert.deepEqual(Object.keys(entry).sort(), ['agentId', 'latencyMs', 'path', 'status', 'vm']);
    assert.equal(entry.vm, 'build1');
    assert.equal(entry.agentId, 'claude');
    assert.equal(entry.path, '/rocket-agent/claude/v1/messages');
    assert.equal(entry.status, 200);
    assert.ok(!JSON.stringify(ctx.logs).includes(HOST_TOKEN));
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: unknown, missing or revoked session gives 401 rocket_agent_session_invalid', async () => {
  const ctx = await setup();
  try {
    const sid = await signedIn(ctx);
    const none = await guest(ctx.port, { path: '/rocket-agent/claude/v1/x', body: '' });
    assert.equal(none.status, 401);
    assert.equal(JSON.parse(none.body).error, 'rocket_agent_session_invalid');
    const unknown = await guest(ctx.port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': 'nope' }, body: '' });
    assert.equal(unknown.status, 401);
    ctx.sessions.revokeVm('build1');
    const revoked = await guest(ctx.port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': sid }, body: '' });
    assert.equal(revoked.status, 401);
    assert.equal(JSON.parse(revoked.body).error, 'rocket_agent_session_invalid');
    assert.equal(ctx.calls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: a session for another agent or another VM gives 403', async () => {
  const ctx = await setup({ agents: {
    claude: { apiHost: 'api.example.test', auth: 'x-api-key' },
    opencode: { apiHost: 'api.example.test', auth: 'bearer' },
  } });
  try {
    await signedIn(ctx, 'claude');
    const otherAgent = ctx.sessions.issue('build1', 'opencode');
    const r1 = await guest(ctx.port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': otherAgent }, body: '' });
    assert.equal(r1.status, 403);
    const otherVm = ctx.sessions.issue('build2', 'claude');
    const r2 = await guest(ctx.port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': otherVm }, body: '' });
    assert.equal(r2.status, 403);
    assert.equal(ctx.calls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: unconfigured agent or non-agent path gives 404', async () => {
  const ctx = await setup();
  try {
    const sid = await signedIn(ctx);
    const r1 = await guest(ctx.port, { path: '/rocket-agent/codex/v1/x', headers: { 'x-api-key': sid }, body: '' });
    assert.equal(r1.status, 404);
    const r2 = await guest(ctx.port, { path: '/somewhere/else', headers: { 'x-api-key': sid }, body: '' });
    assert.equal(r2.status, 404);
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: signed-out and reauth-required accounts never reach upstream', async () => {
  const ctx = await setup();
  try {
    const sid = await signedIn(ctx);
    ctx.accounts.set('claude', { status: 'reauth_required' });
    const r1 = await guest(ctx.port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': sid }, body: '' });
    assert.equal(r1.status, 401);
    assert.equal(JSON.parse(r1.body).error, 'rocket_agent_reauth_required');
    ctx.accounts.set('claude', { status: 'signed_out' });
    const r2 = await guest(ctx.port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': sid }, body: '' });
    assert.equal(JSON.parse(r2.body).error, 'rocket_agent_signed_out');
    assert.equal(ctx.calls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: an expired access token gives reauth_required (refresh is not in this part)', async () => {
  const ctx = await setup();
  try {
    const sid = await signedIn(ctx, 'claude', { expiresAt: '2001-01-01T00:00:00Z' });
    const r = await guest(ctx.port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': sid }, body: '' });
    assert.equal(r.status, 401);
    assert.equal(JSON.parse(r.body).error, 'rocket_agent_reauth_required');
    assert.equal(ctx.calls.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: a locked or denied store gives 503 rocket_agent_store_unavailable', async () => {
  const ctx = await setup();
  try {
    const sid = await signedIn(ctx);
    ctx.backend.read = () => { throw new StoreError('locked'); };
    // Fresh proxy with an empty cache, so the store is read again.
    const proxy = createAgentProxy({
      agents: { claude: { apiHost: 'api.example.test', auth: 'x-api-key' } },
      store: createStore({ backend: ctx.backend }),
      accounts: ctx.accounts,
      sessions: ctx.sessions,
      upstream: fakeUpstream(ctx.calls),
    });
    const listeners = createVmListeners(proxy);
    const port = await listeners.start('build1', 0);
    try {
      const r = await guest(port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': sid }, body: '' });
      assert.equal(r.status, 503);
      assert.equal(JSON.parse(r.body).error, 'rocket_agent_store_unavailable');
      assert.equal(ctx.calls.length, 0);
    } finally {
      await listeners.stop('build1');
    }
  } finally {
    await ctx.cleanup();
  }
});

test('proxy: an upstream failure gives 502 and never echoes auth', async () => {
  const ctx = await setup();
  try {
    const sid = await signedIn(ctx);
    const failing = () => {
      const r = new PassThrough();
      setImmediate(() => r.emit('error', new Error('connection reset')));
      return r;
    };
    const proxy = createAgentProxy({
      agents: { claude: { apiHost: 'api.example.test', auth: 'x-api-key' } },
      store: ctx.store,
      accounts: ctx.accounts,
      sessions: ctx.sessions,
      upstream: failing,
    });
    const listeners = createVmListeners(proxy);
    const port = await listeners.start('build1', 0);
    try {
      const r = await guest(port, { path: '/rocket-agent/claude/v1/x', headers: { 'x-api-key': sid }, body: '' });
      assert.equal(r.status, 502);
      assert.equal(JSON.parse(r.body).error, 'rocket_agent_upstream_error');
      assert.ok(!r.body.includes(HOST_TOKEN));
    } finally {
      await listeners.stop('build1');
    }
  } finally {
    await ctx.cleanup();
  }
});
