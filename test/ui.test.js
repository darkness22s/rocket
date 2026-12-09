'use strict';
// Static checks for the desktop UI. No browser and no dependencies: app.js must parse, and every element id it
// reads with $('...') must exist in index.html (a missing id would throw at runtime and stop the whole UI).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const UI = path.join(__dirname, '..', 'desktop', 'ui');
const read = (f) => fs.readFileSync(path.join(UI, f), 'utf8');

test('app.js parses as a classic script', () => {
  new vm.Script(read('app.js'), { filename: 'app.js' }); // throws on a syntax error
});

test('every $("id") in app.js and charts.js exists in index.html', () => {
  const html = read('index.html');
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const f of ['app.js', 'charts.js']) {
    const used = new Set([...read(f).matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
    const missing = [...used].filter((id) => !ids.has(id));
    assert.deepEqual(missing, [], `${f} reads ids missing from index.html`);
  }
});
