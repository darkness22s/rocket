'use strict';
// Proxy session ids (spec part 1, section 1.1). The raw proxySessionId goes only to the VM. The daemon stores
// SHA-256 hashes in <dataDir>/proxy-sessions.json, each bound to the VM and agent it was issued for.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function hashSession(raw) {
  return crypto.createHash('sha256').update(String(raw), 'utf8').digest('hex');
}

function readAll(file) {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeAll(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// `file` is injectable for tests; production passes <dataDir>/proxy-sessions.json.
function createSessions({ file }) {
  return {
    // Issues a session for one VM and agent. Returns the raw id once; only its hash is stored.
    issue(vm, agentId) {
      const raw = crypto.randomBytes(32).toString('base64url');
      const all = readAll(file);
      all[hashSession(raw)] = { vm, agentId, createdAt: new Date().toISOString() };
      writeAll(file, all);
      return raw;
    },
    // Returns {vm, agentId, createdAt} for a raw id, or null when unknown or revoked.
    lookup(raw) {
      if (typeof raw !== 'string' || !raw) return null;
      return readAll(file)[hashSession(raw)] || null;
    },
    // Deletes every session of one VM (rocket agent revoke <vm>, and rocket rm <vm>). Other VMs keep working.
    revokeVm(vm) {
      const all = readAll(file);
      let removed = 0;
      for (const [hash, entry] of Object.entries(all)) {
        if (entry.vm === vm) {
          delete all[hash];
          removed += 1;
        }
      }
      if (removed) writeAll(file, all);
      return removed;
    },
  };
}

module.exports = { createSessions, hashSession };
