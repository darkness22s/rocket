'use strict';
// Hetzner Cloud provider. One bearer-token REST API, called with fetch (no dependencies).
// Lifecycle: createServer (debian-12 + cloud-init, or a snapshot) -> hibernate (poweroff, snapshot, delete server).
// A stopped Hetzner server is still billed, so "stop" hibernates. Errors carry a `status` for the HTTP layer.

const creds = require('../credentials');

const API = 'https://api.hetzner.cloud/v1';
const IMAGE = 'debian-12';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

// Every API call goes through here. The token only travels in the Authorization header, never in messages.
async function api(method, route, body, token = creds.hetznerToken()) {
  if (!token) throw fail(401, 'no Hetzner token: set HCLOUD_TOKEN or run `rocket cloud login hetzner`');
  const res = await fetch(`${API}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* non-JSON error page */ }
  if (!res.ok) {
    const detail = json.error ? json.error.message : text.slice(0, 200);
    throw fail(res.status === 401 ? 401 : 502, `hetzner ${method} ${route.split('?')[0]} failed (${res.status}): ${detail}`);
  }
  return json;
}

const labelsFor = (name) => ({ rocket: '1', 'rocket-box': name });
const ipOf = (server) => server.public_net.ipv4.ip;

// Hourly EUR price of a server type in a location (gross, as Hetzner bills it).
async function priceFor(serverType, region) {
  const r = await api('GET', `/server_types?name=${encodeURIComponent(serverType)}`);
  const st = (r.server_types || [])[0];
  if (!st) throw fail(400, `unknown Hetzner server type "${serverType}"`);
  const price = (st.prices || []).find((p) => p.location === region);
  if (!price) throw fail(400, `server type ${serverType} is not offered in ${region}`);
  return Number(price.price_hourly.gross);
}

// Used by `rocket cloud login` before the token is saved.
async function verifyToken(token) {
  await api('GET', '/locations', undefined, token);
}

async function waitServer(id, wanted, timeoutSec = 300) {
  const end = Date.now() + timeoutSec * 1000;
  while (Date.now() < end) {
    const s = (await api('GET', `/servers/${id}`)).server;
    if (s && wanted(s)) return s;
    await sleep(5000);
  }
  throw fail(504, `hetzner server ${id} did not reach the expected state within ${timeoutSec}s`);
}

async function waitAction(actionId, timeoutSec = 900) {
  const end = Date.now() + timeoutSec * 1000;
  while (Date.now() < end) {
    const a = (await api('GET', `/actions/${actionId}`)).action;
    if (a.status === 'success') return a;
    if (a.status === 'error') throw fail(502, `hetzner action ${actionId} failed: ${a.error ? a.error.message : 'unknown error'}`);
    await sleep(5000);
  }
  throw fail(504, `hetzner action ${actionId} did not finish within ${timeoutSec}s`);
}

// Creates a server from the base image (with cloud-init user data) or from a snapshot (no user data).
async function createServer(name, { region, serverType, image, userData }) {
  const body = {
    name: `rocket-${name}`,
    server_type: serverType,
    image: image ? String(image) : IMAGE,
    location: region,
    start_after_create: true,
    labels: labelsFor(name),
  };
  if (userData) body.user_data = userData;
  return (await api('POST', '/servers', body)).server;
}

// Powers off, snapshots the disk (the host key and data come with it), then deletes the server.
// Returns the fields to store: no server, no IP, and the snapshot id.
async function hibernate(name, remote) {
  const id = remote.serverId;
  const current = (await api('GET', `/servers/${id}`)).server;
  if (current.status !== 'off') {
    const off = await api('POST', `/servers/${id}/actions/poweroff`);
    await waitAction(off.action.id, 300);
  }
  const snap = await api('POST', `/servers/${id}/actions/create_image`, {
    type: 'snapshot',
    description: `rocket-${name}`,
    labels: labelsFor(name),
  });
  await waitAction(snap.action.id);
  await api('DELETE', `/servers/${id}`);
  return { serverId: null, ip: null, snapshotId: snap.image.id };
}

// Deleting something that is already gone (404) is fine. Any other failure is thrown, so the local record is kept.
async function deleteQuiet(route) {
  try {
    await api('DELETE', route);
  } catch (e) {
    if (e.status !== 404 && !/\(404\)/.test(e.message)) throw e;
  }
}

async function deleteImage(imageId) {
  await deleteQuiet(`/images/${imageId}`);
}

async function remove(remote) {
  if (remote.serverId) await deleteQuiet(`/servers/${remote.serverId}`);
  if (remote.snapshotId) await deleteImage(remote.snapshotId);
}

// Maps Hetzner's server status to Rocket's state words.
async function status(remote) {
  if (!remote.serverId) return { state: remote.snapshotId ? 'hibernated' : 'removed', ip: null };
  const s = (await api('GET', `/servers/${remote.serverId}`)).server;
  const state = s.status === 'running' ? 'running' : s.status === 'off' ? 'stopped' : 'booting';
  return { state, ip: ipOf(s) };
}

// Servers labelled rocket=1, for the reaper to compare with the local records.
async function listRocketServers() {
  const r = await api('GET', '/servers?label_selector=rocket%3D1');
  return (r.servers || []).map((s) => ({ id: s.id, box: s.labels && s.labels['rocket-box'] }));
}

module.exports = {
  IMAGE, priceFor, verifyToken, waitServer, createServer, hibernate, deleteImage, remove, status, listRocketServers, ipOf,
};
