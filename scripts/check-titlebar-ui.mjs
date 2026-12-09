// UI check for the custom window controls. Runs in CI with Playwright (installed there with --no-save).
// The Tauri window API is replaced by a stub that records calls, so no app or daemon is needed.
import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pageUrl = pathToFileURL(join(root, 'desktop/ui/index.html')).href;

const STUB = `
  window.__calls = [];
  const rec = (name) => () => { window.__calls.push(name); return Promise.resolve(); };
  const win = {
    minimize: rec('minimize'),
    toggleMaximize: rec('toggleMaximize'),
    close: rec('close'),
    startDragging: rec('startDragging'),
    isMaximized: () => Promise.resolve(false),
    onResized: () => Promise.resolve(() => {}),
  };
  window.__TAURI__ = {
    core: { invoke: () => Promise.resolve(null) },
    event: { listen: () => Promise.resolve(() => {}) },
    window: { getCurrentWindow: () => win },
  };
`;

const failures = [];
const expect = (cond, msg) => { if (!cond) failures.push(msg); };

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
  await page.addInitScript(STUB);
  await page.goto(pageUrl);

  const calls = () => page.evaluate(() => window.__calls.slice());
  const reset = () => page.evaluate(() => { window.__calls.length = 0; });

  // Caption buttons call the window API.
  await page.click('#winMin');
  await page.click('#winMax');
  await page.click('#winClose');
  const buttons = await calls();
  expect(JSON.stringify(buttons) === JSON.stringify(['minimize', 'toggleMaximize', 'close']),
    `caption buttons recorded ${JSON.stringify(buttons)}, expected minimize, toggleMaximize, close`);
  await reset();

  // A press on the header drags; a press on a button in the header does not.
  await page.locator('.main-head').dispatchEvent('mousedown', { button: 0 });
  expect(JSON.stringify(await calls()) === '["startDragging"]', `mousedown on .main-head recorded ${JSON.stringify(await calls())}`);
  await reset();
  // #moreBtn replaced #sshBtn in the header (desktop UI redesign): both are header buttons that must not drag.
  await page.locator('#moreBtn').dispatchEvent('mousedown', { button: 0 });
  expect((await calls()).length === 0, `mousedown on #sshBtn recorded ${JSON.stringify(await calls())}`);
  await reset();

  // Double-click on the sidebar header toggles maximize.
  await page.locator('.side-head').dispatchEvent('dblclick');
  expect(JSON.stringify(await calls()) === '["toggleMaximize"]', `dblclick on .side-head recorded ${JSON.stringify(await calls())}`);

  // Layout: the splash is gone, the controls sit in the top-right corner, and no opaque element
  // wider than 80% of the viewport sits above y = 40 (the old full-width strip).
  await page.evaluate(() => document.body.classList.remove('booting'));
  const layout = await page.evaluate(() => {
    const vw = window.innerWidth;
    const wide = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.top >= 40 || r.width <= 0.8 * vw || r.height <= 0) continue;
      const parts = getComputedStyle(el).backgroundColor.replace(/rgba?\(|\)/g, '').split(',').map(parseFloat);
      const alpha = parts.length === 4 ? parts[3] : 1;
      const transparent = Number.isNaN(parts[0]) || alpha === 0;
      if (!transparent && alpha >= 1) wide.push(el.tagName + '.' + el.className);
    }
    const c = document.querySelector('.tb-controls').getBoundingClientRect();
    return { wide, top: c.top, right: c.right, vw };
  });
  expect(layout.wide.length === 0, `opaque wide element(s) above y=40: ${layout.wide.join(', ')}`);
  expect(layout.top === 0 && Math.abs(layout.right - layout.vw) < 1,
    `caption controls at top=${layout.top}, right=${layout.right}; expected top-right corner of ${layout.vw}px`);
} finally {
  await browser.close();
}

if (failures.length) {
  console.error('titlebar UI check failed:');
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log('titlebar UI check: ok');
