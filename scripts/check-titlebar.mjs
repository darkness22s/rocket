// Static checks for the custom window controls (no dependencies).
// Fails the build when the window config, the markup or the capabilities drift from the titlebar design.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const failures = [];
const check = (ok, msg) => { if (!ok) failures.push(msg); };

// 1. Window config: no native frame, with the shadow and resize handles Windows 11 needs.
const conf = JSON.parse(read('desktop/src-tauri/tauri.conf.json'));
const win = conf.app.windows.find((w) => w.label === 'main');
check(win, 'tauri.conf.json: no window labelled "main"');
if (win) {
  check(win.decorations === false, 'tauri.conf.json: main.decorations must be false');
  check(win.shadow === true, 'tauri.conf.json: main.shadow must be true');
  check(win.resizable === true, 'tauri.conf.json: main.resizable must be true');
}

// 2. Markup: no top strip left, and the caption buttons live inside <main class="main">.
const html = read('desktop/ui/index.html');
check(!html.includes('.titlebar'), 'index.html: .titlebar rule or selector still present');
check(!html.includes('class="titlebar"'), 'index.html: titlebar element still present');
check(!html.includes('--tb-h'), 'index.html: --tb-h still present');
const mainStart = html.indexOf('<main class="main">');
const mainEnd = html.lastIndexOf('</main>');
check(mainStart !== -1 && mainEnd > mainStart, 'index.html: <main class="main"> not found');
const mainBody = mainStart === -1 ? '' : html.slice(mainStart, mainEnd);
for (const id of ['winMin', 'winMax', 'winClose']) {
  check(mainBody.includes(`id="${id}"`), `index.html: #${id} must sit inside .main`);
}

// 3. Capabilities: every window call the UI makes is allowed.
const caps = JSON.parse(read('desktop/src-tauri/capabilities/default.json'));
const perms = new Set(caps.permissions.map((p) => (typeof p === 'string' ? p : p.identifier)));
for (const p of [
  'core:window:allow-minimize',
  'core:window:allow-maximize',
  'core:window:allow-unmaximize',
  'core:window:allow-toggle-maximize',
  'core:window:allow-is-maximized',
  'core:window:allow-close',
  'core:window:allow-start-dragging',
]) {
  check(perms.has(p), `capabilities/default.json: missing ${p}`);
}

if (failures.length) {
  console.error('titlebar static check failed:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('titlebar static check: ok');
