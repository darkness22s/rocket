'use strict';
// Downloads base cloud images once, verifies their checksum, and caches them.
// Two bases: "alpine" (tiny, headless, default) and "ubuntu" (for the desktop profile).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Readable, Transform } = require('stream');
const { pipeline } = require('stream/promises');
const P = require('./platform');

const ALPINE = 'https://dl-cdn.alpinelinux.org/alpine/v3.21/releases/cloud';
const UBUNTU = 'https://cloud-images.ubuntu.com/noble/current';

const CATALOG = {
  alpine: {
    x86_64: {
      url: `${ALPINE}/nocloud_alpine-3.21.7-x86_64-bios-cloudinit-r0.qcow2`,
      sums: `${ALPINE}/nocloud_alpine-3.21.7-x86_64-bios-cloudinit-r0.qcow2.sha512`,
      algo: 'sha512',
    },
    aarch64: {
      url: `${ALPINE}/nocloud_alpine-3.21.7-aarch64-uefi-cloudinit-r0.qcow2`,
      sums: `${ALPINE}/nocloud_alpine-3.21.7-aarch64-uefi-cloudinit-r0.qcow2.sha512`,
      algo: 'sha512',
    },
  },
  ubuntu: {
    x86_64: {
      url: `${UBUNTU}/noble-server-cloudimg-amd64.img`,
      sums: `${UBUNTU}/SHA256SUMS`,
      algo: 'sha256',
    },
    aarch64: {
      url: `${UBUNTU}/noble-server-cloudimg-arm64.img`,
      sums: `${UBUNTU}/SHA256SUMS`,
      algo: 'sha256',
    },
  },
};

// Checksum files come in two shapes: "<hash>  <file>" (one line) or a multi-file SUMS list.
// Accepts "<hash>  <file>", "<hash> *<file>" (binary marker), and a bare "<hash>" file (Alpine's .sha512).
function expectedHash(sumsText, fileName) {
  const lines = sumsText.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    const [hash, name] = line.split(/\s+/);
    if (hash && name && name.replace(/^\*/, '') === fileName) return hash;
  }
  if (lines.length === 1 && /^[0-9a-f]+$/i.test(lines[0].split(/\s+/)[0])) {
    return lines[0].split(/\s+/)[0];
  }
  return null;
}

async function ensureBaseImage(base, arch) {
  const entry = CATALOG[base] && CATALOG[base][arch];
  if (!entry) throw new Error(`no ${base} base image for architecture ${arch}`);

  const dir = path.join(P.dataDir(), 'images');
  fs.mkdirSync(dir, { recursive: true });
  const fileName = path.basename(entry.url);
  const file = path.join(dir, fileName);
  if (fs.existsSync(file)) return file;

  const sumsRes = await fetch(entry.sums);
  if (!sumsRes.ok) throw new Error(`could not fetch checksums: HTTP ${sumsRes.status}`);
  const expected = expectedHash(await sumsRes.text(), fileName);
  if (!expected) throw new Error(`no checksum listed for ${fileName}`);

  const res = await fetch(entry.url);
  if (!res.ok) throw new Error(`could not download base image: HTTP ${res.status}`);

  const tmp = `${file}.part`;
  const hash = crypto.createHash(entry.algo);
  const hasher = new Transform({
    transform(chunk, _enc, cb) {
      hash.update(chunk);
      cb(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(res.body), hasher, fs.createWriteStream(tmp));

  if (hash.digest('hex') !== expected) {
    fs.rmSync(tmp, { force: true });
    throw new Error(`${base} base image checksum mismatch; download discarded`);
  }
  fs.renameSync(tmp, file);
  return file;
}

module.exports = { ensureBaseImage, CATALOG, expectedHash };
