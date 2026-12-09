'use strict';
// Cloud credentials. HCLOUD_TOKEN wins; otherwise <dataDir>/credentials.json (written by `rocket cloud login hetzner`).
// The token is only ever sent to api.hetzner.cloud. It never goes into vm.json, API output or logs.
//
// NOT YET: the spec asks for DPAPI encryption on Windows. The file is plain JSON with mode 0600, which Windows
// ignores. Until DPAPI lands, prefer HCLOUD_TOKEN on Windows.

const fs = require('fs');
const path = require('path');
const P = require('./platform');

function credentialsFile() {
  return path.join(P.dataDir(), 'credentials.json');
}

function hetznerToken() {
  const fromEnv = (process.env.HCLOUD_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  if (!fs.existsSync(credentialsFile())) return null;
  try {
    const c = JSON.parse(fs.readFileSync(credentialsFile(), 'utf8'));
    return (c.hetzner && c.hetzner.token) || null;
  } catch {
    return null;
  }
}

function saveHetznerToken(token) {
  fs.mkdirSync(P.dataDir(), { recursive: true });
  fs.writeFileSync(credentialsFile(), JSON.stringify({ hetzner: { token } }, null, 2), { mode: 0o600 });
}

module.exports = { hetznerToken, saveHetznerToken, credentialsFile };
