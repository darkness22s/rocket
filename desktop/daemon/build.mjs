// Builds the Rocket daemon into one Windows executable that Tauri ships as a sidecar.
//   1. bundle ../src + daemon/entry.js into one CommonJS file (esbuild, dev-time only)
//   2. make a Node single-executable blob (node --experimental-sea-config)
//   3. copy node.exe and inject the blob (postject)
// Output: src-tauri/binaries/vmctl-daemon-x86_64-pc-windows-msvc.exe
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, 'dist');
const bundle = join(dist, 'vmctl-daemon.cjs');
const blob = join(dist, 'sea-prep.blob');
const outDir = resolve(here, '..', 'src-tauri', 'binaries');
const triple = 'x86_64-pc-windows-msvc';
const out = join(outDir, `vmctl-daemon-${triple}.exe`);

if (process.platform !== 'win32') {
  console.error('build:daemon currently targets Windows only (see README for macOS/Linux plans).');
  process.exit(1);
}

mkdirSync(dist, { recursive: true });
mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [join(here, 'entry.js')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  outfile: bundle,
  logLevel: 'warning',
});

const seaConfig = join(dist, 'sea-config.json');
writeFileSync(seaConfig, JSON.stringify({
  main: bundle,
  output: blob,
  disableExperimentalSEAWarning: true,
}, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit' });

copyFileSync(process.execPath, out);
execFileSync(process.execPath, [
  join(here, '..', 'node_modules', 'postject', 'dist', 'cli.js'),
  out,
  'NODE_SEA_BLOB',
  blob,
  '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
], { stdio: 'inherit' });

if (!existsSync(out)) throw new Error('daemon executable was not produced');
console.log(JSON.stringify({ daemon: out }));
