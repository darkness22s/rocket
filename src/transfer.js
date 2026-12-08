'use strict';
// Copies files from the host into a running VM. The bytes travel over the VM's ssh port with its key,
// the same way `exec` runs commands: `ssh ... "cat > <path>"` with the file on stdin. Streaming through
// ssh avoids scp, which misreads Windows drive letters such as C:\ as a remote host name.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const P = require('./platform');
const vm = require('./vm');

// Single-quote a string for the guest's POSIX shell.
function quote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

// The guest user's home is "~" (or "~/..."). Expanded in the guest shell, not on the host.
function targetExpr(target) {
  if (target === '~') return '"$HOME"';
  if (target.startsWith('~/')) return `"$HOME"/${quote(target.slice(2))}`;
  return quote(target);
}

// Runs in the guest. A target that ends in "/" or names an existing folder gets the file name added.
// The final path is printed so the caller can report it.
function remoteCommand(target, fileName) {
  return [
    `p=${targetExpr(target)}`,
    `b=${quote(fileName || '')}`,
    'case "$p" in */) p="$p$b";; esac',
    'if [ -d "$p" ]; then p="$p/$b"; fi',
    'cat > "$p" && printf \'%s\' "$p"',
  ].join('; ');
}

// Streams `source` (a readable stream) into `target` in the VM. Resolves with the remote path it wrote.
function upload(vmName, source, target, fileName) {
  const v = vm.readVm(vmName);
  if (!v) return Promise.reject(new vm.HttpError(404, `no such vm: ${vmName}`));
  if (!vm.getVm(vmName).running) return Promise.reject(new vm.HttpError(409, `vm "${vmName}" is not running`));
  if (typeof target !== 'string' || !target.trim()) {
    return Promise.reject(new vm.HttpError(400, 'the remote path is required'));
  }
  if ((target === '~' || target.endsWith('/')) && !fileName) {
    return Promise.reject(new vm.HttpError(400, 'a file name is required when the remote path is a folder'));
  }
  const ssh = P.findExe('ssh');
  if (!ssh) return Promise.reject(new vm.HttpError(500, 'ssh not found; run `rocket doctor`'));

  return new Promise((resolve, reject) => {
    const child = spawn(ssh, vm.sshArgs(v, remoteCommand(target, fileName)), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let bytes = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(err);
    };

    source.on('data', (d) => { bytes += d.length; });
    source.on('error', (e) => fail(e));
    child.stdin.on('error', () => {}); // EPIPE if ssh exits first; the close handler reports it
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => fail(new vm.HttpError(500, e.message)));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (code !== 0) {
        reject(new vm.HttpError(502, `upload failed (ssh exit ${code}): ${stderr.trim() || 'no detail from the VM'}`));
      } else {
        resolve({ vm: vmName, remotePath: stdout, bytes });
      }
    });
    source.pipe(child.stdin);
  });
}

// Used by the daemon's upload route. `req` is the incoming request body, streamed without buffering.
function uploadStream(vmName, req, target, fileName) {
  return upload(vmName, req, target, fileName);
}

// Used by `rocket cp <local-file> <vm>:<remote-path>`. Needs no daemon.
function copyToVm(vmName, localPath, remotePath) {
  const local = path.resolve(localPath);
  if (!fs.existsSync(local)) return Promise.reject(new Error(`local file not found: ${local}`));
  if (!fs.statSync(local).isFile()) return Promise.reject(new Error(`not a file: ${local}`));
  return upload(vmName, fs.createReadStream(local), remotePath, path.basename(local))
    .then((r) => ({ ...r, localFile: local }));
}

module.exports = { uploadStream, copyToVm, remoteCommand };
