'use strict';
// Metadata for each agent account: <dataDir>/agent-accounts.json (spec part 1, section 1.1).
// It holds agentId, status, expiresAt and an account label. It never holds a token. Writes refuse any
// token-looking key, so a future change cannot leak one into this file by accident.

const fs = require('fs');
const path = require('path');

const STATUSES = new Set(['signed_in', 'signed_out', 'reauth_required', 'proxy_down']);
const TOKEN_KEY_RE = /token|secret|password|code|verifier/i;

function readAll(file) {
  if (!fs.existsSync(file)) return {};
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeAll(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file); // atomic replace on the same volume
}

function assertNoTokens(record) {
  for (const key of Object.keys(record)) {
    if (TOKEN_KEY_RE.test(key)) throw new Error(`agent-accounts.json must not hold "${key}"`);
  }
}

// `file` is injectable for tests; production passes <dataDir>/agent-accounts.json.
function createAccounts({ file }) {
  return {
    get(agentId) {
      return readAll(file)[agentId] || null;
    },
    list() {
      return readAll(file);
    },
    set(agentId, input) {
      // Check the raw input first: destructuring would silently drop an extra token key.
      assertNoTokens(input);
      const { status, expiresAt = null, accountLabel = null } = input;
      if (!STATUSES.has(status)) throw new Error(`unknown status: ${status}`);
      const record = { agentId, status, expiresAt, accountLabel };
      assertNoTokens(record);
      const all = readAll(file);
      all[agentId] = record;
      writeAll(file, all);
      return record;
    },
    remove(agentId) {
      const all = readAll(file);
      delete all[agentId];
      writeAll(file, all);
    },
  };
}

module.exports = { createAccounts, STATUSES };
