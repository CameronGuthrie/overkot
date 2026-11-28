'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { logDirectory, openDiagnostics, logEvent, isLogging, closeDiagnostics } = require('../src/modules/positionDiagnostics');

test('the portable launcher location takes precedence over the extracted Electron binary', () => {
  const launch = path.resolve('some folder'), outer = path.join(launch, 'renamed.exe');
  const inner = path.resolve('temporary extraction', 'Overkot.exe');
  assert.equal(logDirectory({ PORTABLE_EXECUTABLE_DIR: launch }, inner), launch);
  assert.equal(logDirectory({ PORTABLE_EXECUTABLE_FILE: outer }, inner), launch);
  assert.equal(logDirectory({}, inner), path.dirname(inner));
});

test('each run writes its own timestamped log, readable during a wait and flushed on quit', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'overkot-position-'));
  t.after(async () => { await closeDiagnostics(); fs.rmSync(directory, { recursive: true, force: true }); });
  const options = { directory, version: '0.0.25', revision: 'test', onError: assert.fail };
  const first = openDiagnostics(options);
  assert.equal(isLogging(), true);
  assert.equal(path.dirname(first), directory);
  assert.match(path.basename(first), /^overkot-position-.*\.log$/);
  logEvent('tracking.progress', { completedPasses: 2 });
  for (let attempt = 0; attempt < 100 && !fs.readFileSync(first, 'utf8').includes('tracking.progress'); attempt++) {
    await delay(10);
  }
  const records = () => fs.readFileSync(first, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(records().map(row => row.event), ['app.start', 'tracking.progress']);
  await closeDiagnostics();
  assert.equal(records().at(-1).event, 'app.quit');
  assert.equal(isLogging(), false);
  const second = openDiagnostics(options);
  await closeDiagnostics();
  assert.notEqual(first, second);
  assert.equal(records()[1].completedPasses, 2);
  assert.ok(records().every(row => Number.isInteger(row.sinceLaunchMs) && Number.isFinite(Date.parse(row.time))));
});

test('a launcher directory that cannot be opened reports a file error and tracking can continue', async () => {
  const errors = [];
  const filename = openDiagnostics({ directory: __filename, onError: code => errors.push(code) });
  assert.equal(filename, null);
  assert.equal(errors.length, 1);
  assert.equal(isLogging(), false);
  logEvent('game.detected');
  await closeDiagnostics();
});
