'use strict';
// Provider tokens for agent sign-in (spec part 1, section 1.1). One generic credential per agent account,
// target `rocket-agent:<agentId>`, holding JSON {accessToken, refreshToken, expiresAt, scopes}.
//
// This is NOT src/credentials.js. That file writes plain JSON and is never used for agent tokens.
// There is no plaintext fallback: if the OS store is missing or fails, every call throws
// StoreError('rocket_agent_store_unavailable') and the caller must fail the sign-in.

const { spawnSync } = require('child_process');
const P = require('./platform');

const CRED_MAX_BLOB_BYTES = 5 * 512; // CRED_MAX_CREDENTIAL_BLOB_SIZE, verified against Microsoft's CREDENTIALW docs
const AGENT_ID_RE = /^[a-z][a-z0-9-]{1,30}$/;

class StoreError extends Error {
  constructor(message) {
    super(message);
    this.code = 'rocket_agent_store_unavailable';
    this.status = 503;
  }
}

function targetFor(agentId) {
  if (typeof agentId !== 'string' || !AGENT_ID_RE.test(agentId)) {
    throw new Error('agentId must be lowercase letters, digits and dashes');
  }
  return `rocket-agent:${agentId}`;
}

// PowerShell + advapi32 (CredReadW / CredWriteW / CredDeleteW). The script is passed with -EncodedCommand so no
// quoting is needed. The target comes in through an env var and the blob through stdin as base64, so neither
// appears on the command line. Exit codes: 0 ok, 3 not found (read/delete), 1 other error.
const WIN_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RocketCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public long LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  public static extern void CredFree(IntPtr buffer);
}
'@
$op = $env:ROCKET_CRED_OP
$target = $env:ROCKET_CRED_TARGET
$ERROR_NOT_FOUND = 1168
$CRED_TYPE_GENERIC = 1
if ($op -eq 'read') {
  $ptr = [IntPtr]::Zero
  if (-not [RocketCred]::CredReadW($target, $CRED_TYPE_GENERIC, 0, [ref]$ptr)) {
    if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq $ERROR_NOT_FOUND) { exit 3 }
    exit 1
  }
  try {
    $c = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [type][RocketCred+CREDENTIAL])
    $bytes = New-Object byte[] $c.CredentialBlobSize
    [Runtime.InteropServices.Marshal]::Copy($c.CredentialBlob, $bytes, 0, $c.CredentialBlobSize)
    [Console]::Out.Write([Convert]::ToBase64String($bytes))
  } finally {
    [RocketCred]::CredFree($ptr)
  }
  exit 0
}
if ($op -eq 'write') {
  $bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())
  $cred = New-Object -TypeName 'RocketCred+CREDENTIAL'
  $cred.Type = $CRED_TYPE_GENERIC
  $cred.TargetName = $target
  $cred.UserName = 'rocket-agent'
  $cred.Persist = 2
  $cred.CredentialBlobSize = $bytes.Length
  $cred.CredentialBlob = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
  try {
    [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $cred.CredentialBlob, $bytes.Length)
    if (-not [RocketCred]::CredWriteW([ref]$cred, 0)) { exit 1 }
  } finally {
    [Runtime.InteropServices.Marshal]::FreeHGlobal($cred.CredentialBlob)
  }
  exit 0
}
if ($op -eq 'delete') {
  if ([RocketCred]::CredDeleteW($target, $CRED_TYPE_GENERIC, 0)) { exit 0 }
  if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq $ERROR_NOT_FOUND) { exit 3 }
  exit 1
}
exit 2
`;

function windowsBackend() {
  const encoded = Buffer.from(WIN_SCRIPT, 'utf16le').toString('base64');
  const run = (op, target, input) => spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded,
  ], {
    encoding: 'utf8',
    input: input || '',
    windowsHide: true,
    timeout: 60000,
    env: { ...process.env, ROCKET_CRED_OP: op, ROCKET_CRED_TARGET: target },
  });
  return {
    read(target) {
      const r = run('read', target);
      if (r.status === 3) return null;
      if (r.status !== 0) throw new StoreError('Windows Credential Manager read failed');
      return Buffer.from(r.stdout.trim(), 'base64').toString('utf8');
    },
    write(target, text) {
      const r = run('write', target, Buffer.from(text, 'utf8').toString('base64'));
      if (r.status !== 0) throw new StoreError('Windows Credential Manager write failed');
    },
    remove(target) {
      const r = run('delete', target);
      if (r.status !== 0 && r.status !== 3) throw new StoreError('Windows Credential Manager delete failed');
    },
  };
}

// macOS Keychain and Linux Secret Service are not implemented yet. Failing closed is the spec's rule (1.1).
function unavailableBackend() {
  const fail = () => { throw new StoreError('no secure credential store on this platform'); };
  return { read: fail, write: fail, remove: fail };
}

function defaultBackend() {
  return P.OS === 'win32' ? windowsBackend() : unavailableBackend();
}

// Returns {get, put, remove}. `backend` is injectable for tests; production uses the OS store.
function createStore({ backend = defaultBackend() } = {}) {
  return {
    get(agentId) {
      const raw = backend.read(targetFor(agentId));
      if (raw === null) return null;
      try {
        return JSON.parse(raw);
      } catch {
        throw new StoreError('stored token blob is not valid JSON');
      }
    },
    put(agentId, tokens) {
      const target = targetFor(agentId);
      const text = JSON.stringify({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        scopes: tokens.scopes,
      });
      if (Buffer.byteLength(text, 'utf8') > CRED_MAX_BLOB_BYTES) {
        throw new StoreError(`token blob exceeds ${CRED_MAX_BLOB_BYTES} bytes`);
      }
      backend.write(target, text);
    },
    remove(agentId) {
      backend.remove(targetFor(agentId)); // idempotent: a missing entry is not an error
    },
  };
}

module.exports = { createStore, StoreError, targetFor, CRED_MAX_BLOB_BYTES };
