'use strict';
// Bridge to CUA Driver inside a desktop VM. Speaks MCP over stdio (the transport CUA Driver documents),
// tunnelled through ssh. Each request opens a short MCP session, sends one request, and closes it.

const { spawn } = require('child_process');
const P = require('./platform');
const vm = require('./vm');

const PROTOCOL = '2024-11-05';

// Environment that puts cua-driver in the same desktop session the vmctl-xorg/vmctl-session units run.
const GUI_ENV = 'export PATH="$HOME/.local/bin:$PATH" DISPLAY=:0 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/vmctl/bus';

function sshCommand(v) {
  return [
    '-i', v.keyPath,
    '-p', String(v.sshPort),
    '-o', 'StrictHostKeyChecking=no',
    '-o', `UserKnownHostsFile=${require('os').devNull}`,
    '-o', 'LogLevel=ERROR',
    '-o', 'BatchMode=yes',
    '-o', 'IdentitiesOnly=yes',
    `${v.user}@127.0.0.1`,
    `${GUI_ENV}; exec cua-driver mcp`,
  ];
}

// Runs an MCP exchange. `requests` is a list of JSON-RPC messages; the reply to the message
// with id `wantId` is returned.
function mcpExchange(name, requests, wantId, timeoutSec = 120) {
  const v = vm.readVm(name);
  if (!v) return Promise.reject(new vm.HttpError(404, `no such vm: ${name}`));
  const ssh = P.findExe('ssh');
  if (!ssh) return Promise.reject(new vm.HttpError(500, 'ssh not found; run `rocket doctor`'));

  return new Promise((resolve, reject) => {
    const child = spawn(ssh, sshCommand(v), { windowsHide: true });
    let buf = '';
    let stderr = '';
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(new vm.HttpError(504, `gui request timed out after ${timeoutSec}s. stderr: ${stderr.trim()}`)),
      timeoutSec * 1000,
    );

    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish(new vm.HttpError(500, e.message)));
    child.on('close', (code) => {
      if (!done) finish(new vm.HttpError(500, `cua-driver session ended (exit ${code}). stderr: ${stderr.trim()}`));
    });
    child.stdout.on('data', (d) => {
      buf += d;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; } // ignore non-JSON noise
        if (msg.id === wantId) {
          if (msg.error) finish(new vm.HttpError(502, msg.error.message || JSON.stringify(msg.error)));
          else finish(null, msg.result);
          return;
        }
      }
    });

    for (const r of requests) child.stdin.write(JSON.stringify(r) + '\n');
  });
}

const INIT = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'vmctl', version: '0.1.0' } },
};
const INITIALIZED = { jsonrpc: '2.0', method: 'notifications/initialized' };

function listTools(name) {
  return mcpExchange(name, [INIT, INITIALIZED, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }], 2)
    .then((r) => r);
}

function callTool(name, tool, args = {}) {
  if (typeof tool !== 'string' || !tool) throw new vm.HttpError(400, 'body needs {"tool": "<name>", "args": {...}}');
  return mcpExchange(name, [
    INIT,
    INITIALIZED,
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } },
  ], 2, 300);
}

module.exports = { listTools, callTool };
