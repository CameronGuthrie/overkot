'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { ConnectionDiagnostics, inventoryStatus, registerConnectionExport } = require('../src/modules/connectionDiagnostics');
const { hasLiveInventory, LIVE_SESSION_MS } = require('../src/modules/playerIdentity');

test('only live inventory turns the dock green, independent of profile or game log confirmation', () => {
  const now = Date.now();
  let cached = true, last = 0, error = '', expired = false;
  const session = {
    _running: true, accountId: 'b'.repeat(24), getRawInventory: () => ({ PlayerLevel: 1 }),
    getLastSuccessfulPollAt: () => last, getLastPollError: () => error,
    isInventoryCached: () => cached, isNonceExpired: () => expired,
  };
  assert.equal(inventoryStatus(session, now), 'connecting');
  error = 'timeout';
  assert.equal(inventoryStatus(session, now), 'inventory-unavailable');
  last = now;
  assert.notEqual(inventoryStatus(session, now), 'connected', 'A recent file timestamp cannot establish a live session');
  cached = false;
  error = '';
  assert.equal(inventoryStatus(session, now), 'connected');
  delete session.accountId;
  assert.equal(inventoryStatus(session, now), 'connected');
  assert.equal(hasLiveInventory(session, now), false, 'Account services still require a valid identity');
  error = 'network';
  assert.equal(inventoryStatus(session, now + LIVE_SESSION_MS), 'connected');
  assert.equal(inventoryStatus(session, now + LIVE_SESSION_MS + 1), 'inventory-unavailable');
  last += LIVE_SESSION_MS + 2;
  error = '';
  assert.equal(inventoryStatus(session, last), 'connected');
  error = 'account-mismatch';
  assert.equal(inventoryStatus(session, last), 'inventory-unavailable');
  expired = true;
  assert.equal(inventoryStatus(session, last), 'login-required');
  expired = false;
  session._running = false;
  error = '';
  assert.notEqual(inventoryStatus(session, last), 'connected');
});

test('report contains bounded, timestamped, allowlisted events and counters only', () => {
  let time = Date.UTC(2026, 11, 21, 12);
  const diagnostics = new ConnectionDiagnostics(() => time);
  const secret = 'secret@example.com /private/path?token=secret';
  diagnostics.record('game-detected');
  diagnostics.record('login-unconfirmed');
  diagnostics.sessionCheck('', false);
  time += 3000;
  diagnostics.sessionCheck('', false);
  diagnostics.sessionCheck('helper-timeout', false);
  diagnostics.sessionCheck(secret, false);
  diagnostics.record(secret);
  diagnostics.record('constructor');
  diagnostics.record('polling');
  diagnostics.pollResult({ ok: false, reason: 'network', error: secret });
  diagnostics.pollResult({ ok: false, reason: secret });
  diagnostics.pollResult({ ok: true, inventory: { AccountId: secret } });
  const report = diagnostics.report(secret);
  assert.match(report, /Current status +Unknown/);
  assert.match(report, /Session checks +4/);
  assert.match(report, /\[session-pending\].*2 times through 2026-12-21T12:00:03.000Z/);
  assert.match(report, /\[helper-timeout\]/);
  assert.match(report, /\[network\]/);
  assert.match(report, /Failed inventory requests +2/);
  assert.match(report, /Live inventory updates +1/);
  assert.match(report, /Last live inventory update +2026-12-21T12:00:03.000Z/);
  assert.doesNotMatch(report, /secret|example\.com|private|constructor|AccountId|token/);
  for (let i = 0; i < 300; i++) diagnostics.record(i % 2 ? 'waiting' : 'game-detected');
  const bounded = diagnostics.report('waiting');
  assert.equal(bounded.split('Recent events (UTC)\n')[1].trim().split('\n').length, 120);
  assert.doesNotMatch(bounded, /\[login-unconfirmed\]/);
  assert.match(bounded, /Failed inventory requests +2/);
});

test('only the Settings main frame can save a local report, with no renderer-supplied path or content', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overkot-report-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const filePath = path.join(root, 'test.txt');
  const mainFrame = { url: pathToFileURL(path.join(root, 'settings.html')).href + '?section=connections' };
  const sender = { mainFrame };
  const owner = { isDestroyed: () => false, webContents: sender };
  const event = { sender, senderFrame: mainFrame };
  let handler, open, saves = 0;
  const diagnostics = new ConnectionDiagnostics();
  diagnostics.record('connecting');
  registerConnectionExport({
    ipcMain: { handle(channel, callback) { assert.equal(channel, 'connections:export'); handler = callback; } },
    dialog: { showSaveDialog(win, options) {
      assert.equal(win, owner);
      assert.match(options.defaultPath, /^overkot-connection-[\dT-]+\.txt$/);
      saves++;
      return open();
    } },
    getSettingsWindow: () => owner, getLabel: () => 'Connection log',
    getReport: () => diagnostics.report('connecting'), rendererRoot: root,
  });
  assert.deepEqual(await handler({ ...event, senderFrame: { ...mainFrame } }), { status: 'error' });
  assert.deepEqual(await handler({ ...event, sender: { mainFrame } }), { status: 'error' });
  const url = mainFrame.url;
  mainFrame.url = 'https://example.org/settings.html';
  assert.deepEqual(await handler(event), { status: 'error' });
  mainFrame.url = url;
  assert.equal(saves, 0);
  open = () => ({ canceled: true, filePath });
  assert.deepEqual(await handler(event), { status: 'cancelled' });
  assert.equal(fs.existsSync(filePath), false);
  open = () => ({ filePath: root });
  assert.deepEqual(await handler(event), { status: 'error' });
  let close;
  open = () => new Promise(resolve => { close = resolve; });
  const pending = handler(event, { filePath: path.join(root, 'other.txt'), content: 'private' });
  assert.deepEqual(await handler(event), { status: 'error' });
  close({ filePath });
  assert.deepEqual(await pending, { status: 'saved' });
  assert.deepEqual(fs.readdirSync(root), ['test.txt']);
  const text = fs.readFileSync(filePath, 'utf8');
  assert.match(text, /\[connecting\]/);
  assert.doesNotMatch(text, /private|test\.txt/);
});

test('session check errors are contained and late poll callbacks cannot affect the new session log', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const diagnostics = new ConnectionDiagnostics();
  const context = vm.createContext({
    connectionDiagnostics: diagnostics, DEBUG: false, timerState: {}, playerTracking: { refresh() {} },
    InventoryPoller: class {
      constructor(_account, _session, _debug, _read, notify) { this.notify = notify; }
      isInventoryCached() { return true; }
      start() {}
    },
  });
  vm.runInContext(source.slice(source.indexOf('async function checkGameSession('), source.indexOf('function applyCredentialScanStatus(')), context);
  const result = await context.checkGameSession({ async scanForAccountAndNonce() { throw Error('private error'); } });
  assert.equal(result.scanError, 'scan-failed');
  const old = context.startInventoryPolling(), current = context.startInventoryPolling();
  old.notify({ ok: true });
  current.notify({ ok: false, reason: 'server-error' });
  const report = diagnostics.report('inventory-unavailable');
  assert.match(report, /\[session-error\]/);
  assert.match(report, /\[cached-inventory\]/);
  assert.match(report, /\[server-error\]/);
  assert.match(report, /Live inventory updates +0/);
  assert.doesNotMatch(report, /private/);
});

test('the main loop waits for live inventory on both login and relogin and drops green on expiry', async t => {
  const { InventoryPoller } = require('../src/modules/inventoryPoller');
  const { LogWatcher } = require('../src/modules/logWatcher');
  const diagnostics = new ConnectionDiagnostics();
  const source = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');
  const done = new Error('fixture finished');
  const statuses = [];
  let running = true, watcher, reply, step = 0;
  class Watcher { start() {} stop() {} refresh() {} }
  class GameLog extends LogWatcher {
    start() {
      watcher = this;
      // A logout followed by a name-only login before the first session.
      this._logoutSignal = this._loginSignal = true;
    }
    extractAccountId() { return ''; }
  }
  t.mock.method(InventoryPoller.prototype, '_loadCache', function () {
    this._rawInventory = { PlayerLevel: 1 };
    this._inventoryFromCache = true;
  });
  t.mock.method(InventoryPoller.prototype, '_saveCache', () => {});
  t.mock.method(InventoryPoller.prototype, 'start', function () {
    this._running = true;
    this.api.fetchInventory = async () => reply;
  });
  const context = vm.createContext({
    connectionDiagnostics: diagnostics, inventoryStatus, LIVE_SESSION_MS, InventoryPoller, LogWatcher: GameLog,
    DEBUG: false, appStatus: 'waiting', platformSupport: { gameConnection: true }, app: { once() {}, on() {} }, log() {},
    ProcessDetector: class { waitForProcess() { if (!running) throw done; return 1; } isProcessRunning() { return running; } },
    MemoryScanner: class { async scanForAccountAndNonce() { return { accountId: 'a'.repeat(24), nonce: 'fixture' }; } },
    GroupFinderIdentity: Watcher, groupFinder: {}, firebaseConfig: { isConfigured: () => false },
    ArenaWatcher: Watcher, AncestorWatcher: Watcher, DungeonWatcher: Watcher, ArenaPresence: Watcher, dungeonMap: {},
    timerState: {}, playerTracking: new Watcher(), createProfileSessionCheck: () => () => false,
    syncMouseShortcuts() {}, registeredShortcut: null, registeredVisibilityShortcut: null,
    config: { get: (_key, fallback) => fallback }, marketWindow: null, TITLE_TRACKER_ENABLED: false,
    updateInventoryWidgets() {}, avakotAccount: { update() {} }, buildExporter: { update() {} },
    applyOverlayMousePolicy() {}, pushStateToRenderer() {}, applyGameHiddenState() {},
    settingsWindow: { isDestroyed: () => false, webContents: { send: (_channel, { status }) => statuses.push(status) } },
    async sleep(delay) {
      if (delay === 2000) return;
      assert.equal(delay, 500);
      switch (++step) {
        case 1: reply = { reason: 'timeout' }; break;
        case 2: case 4: reply = { data: { PlayerLevel: 2 } }; break;
        case 3: watcher._logoutSignal = watcher._loginSignal = true; return;
        case 5: reply = { nonceExpired: true }; break;
        case 6: running = false; return;
        default: assert.fail('Unexpected extra polling cycle');
      }
      await context.activeInventoryPoller.refreshNow();
    },
  });
  vm.runInContext(source.slice(source.indexOf('async function startBackgroundLoop('), source.indexOf('function applyGameHiddenState()')), context);
  await assert.rejects(context.startBackgroundLoop(), error => error === done);
  assert.deepEqual(statuses, ['waiting', 'connecting', 'inventory-unavailable', 'connected',
    'login-required', 'connecting', 'connected', 'login-required', 'waiting']);
  const report = diagnostics.report('waiting');
  assert.match(report, /\[login-unconfirmed\]/);
  assert.match(report, /\[session-expired\]/);
  assert.match(report, /Live inventory updates +2/);
  assert.doesNotMatch(report, /fixture|aaaaaaaa|PlayerLevel/);
});
