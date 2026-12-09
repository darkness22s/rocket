'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startSource, isRunning } = require('../src/vm');
const { parsePsLine, parseProcStat, isRecordedQemu } = require('../src/proc');

test('start source: the four known sources are kept, anything else is recorded as "api"', () => {
  assert.equal(startSource('ui'), 'ui');
  assert.equal(startSource('cli'), 'cli');
  assert.equal(startSource('restore'), 'restore');
  assert.equal(startSource(undefined), 'api');
  assert.equal(startSource('bogus'), 'api');
});

test('pid reuse: a live pid that is not the recorded qemu process is not a running VM', () => {
  // This test process is alive, but it did not start at the recorded time, so it must not count as the VM.
  assert.equal(isRunning({ name: 'x', pid: process.pid, pidStartedAt: 'not-the-real-start' }), false);
});

test('pid check: a VM with no pid is not running', () => {
  assert.equal(isRunning({ name: 'x', pid: null }), false);
});

test('linux /proc stat: start time is field 22, also when the command name has spaces', () => {
  const stat = '1234 (qemu system) S 1 1234 1234 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 98765 1000 500';
  assert.equal(parseProcStat(stat), '98765');
});

test('macOS ps: lstart and the image name are split apart', () => {
  assert.deepEqual(parsePsLine('Wed Dec  9 20:11:00 2026 /opt/homebrew/bin/qemu-system-aarch64\n'), {
    startedAt: 'Wed Dec  9 20:11:00 2026',
    image: 'qemu-system-aarch64',
  });
  assert.equal(parsePsLine(''), null);
});

test('recorded qemu: same start time and a qemu-system image; anything else is rejected', () => {
  assert.equal(isRecordedQemu({ startedAt: 'A', image: 'qemu-system-x86' }, 'A'), true);
  assert.equal(isRecordedQemu({ startedAt: 'A', image: 'node' }, 'A'), false);
  assert.equal(isRecordedQemu({ startedAt: 'B', image: 'qemu-system-x86' }, 'A'), false);
  assert.equal(isRecordedQemu(null, 'A'), false);
});
