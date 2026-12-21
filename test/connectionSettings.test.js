'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { LANGUAGES, getTranslations } = require('../src/modules/localization');
const script = fs.readFileSync(path.join(__dirname, '../src/renderer/settings.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

function settings(api = {}) {
  const nodes = new Map();
  const node = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { textContent: '', dataset: {},
      addEventListener(type, listener) { this[type] = listener; } });
    return nodes.get(selector);
  };
  let ready, update;
  const context = vm.createContext({
    URLSearchParams,
    document: { querySelector: node, addEventListener(type, fn) { if (type === 'DOMContentLoaded') ready = fn; } },
    window: { addEventListener() {}, api: {
      getState: async () => ({ status: 'waiting' }), onStateUpdate(fn) { update = fn; }, ...api,
    } },
  });
  const run = code => vm.runInContext(code, context);
  run(script);
  run('loadTranslations = receiveConfig = renderOverlayHotkey = () => {}; loadMarket = loadAvakotAccount = loadGamePaths = loadPlayerTracking = loadOverlayDisplays = async () => {}');
  ready();
  return { node, run, update };
}

test('Connections shows live inventory separately from account presence and preserves it on shortcut changes', async () => {
  const { node, run, update } = settings({ getState: async () => ({ status: 'connecting' }) });
  await tick();
  const badge = node('#inventory-connection-status');
  assert.equal(badge.textContent, 'Connecting');
  update({ visibilityShortcutWarning: 'Shortcut unavailable' });
  assert.equal(badge.textContent, 'Connecting');
  update({ status: 'connected' });
  run('avakotAccountState = {signedIn: true, game: {online: false}}; renderAvakotAccount()');
  assert.equal(node('#avakot-account-game-status').textContent, 'Offline');
  assert.equal(badge.textContent, 'Connected');
  assert.equal(badge.dataset.state, 'connected');
  assert.equal(run('shortcutWarnings.overlayVisibilityHotkey'), 'Shortcut unavailable');
  for (const [status, label] of [
    ['permission-denied', 'Access blocked'], ['scan-failed', 'Inventory unavailable'],
    ['login-required', 'Inventory unavailable'], ['inventory-unavailable', 'Inventory unavailable'],
    ['companion', 'Companion mode'], ['waiting', 'Waiting for game'],
  ]) {
    update({ status });
    assert.equal(badge.textContent, label);
    assert.notEqual(badge.dataset.state, 'connected');
    assert.equal(node('#connection-login-hint').hidden, status !== 'login-required');
  }
});

test('a delayed settings snapshot cannot replace a newer inventory status', async () => {
  let finish;
  const { update, node } = settings({ getState: () => new Promise(resolve => { finish = resolve; }) });
  update({ status: 'inventory-unavailable' });
  finish({ status: 'connected' });
  await tick();
  assert.equal(node('#inventory-connection-status').textContent, 'Inventory unavailable');
});

test('the user can export once per dialog and cancel without stale feedback or exposed error details', async () => {
  let calls = 0, finish;
  const { node } = settings({ exportConnectionDiagnostics(...args) {
    calls++;
    assert.deepEqual(args, []);
    if (calls === 1) return new Promise(resolve => { finish = resolve; });
    if (calls === 2) return { status: 'cancelled' };
    if (calls === 3) return { status: 'error', message: 'private path' };
    throw Error('private path');
  } });
  const button = node('#btn-export-connection-log'), feedback = node('#connection-export-status');
  assert.equal(calls, 0);
  const saving = button.click();
  assert.equal(button.disabled, true);
  await button.click();
  assert.equal(calls, 1);
  finish({ status: 'saved' });
  await saving;
  assert.match(feedback.textContent, /saved.*support/);
  assert.equal(feedback.dataset.error, 'false');
  await button.click();
  assert.equal(feedback.textContent, '');
  for (let i = 0; i < 2; i++) {
    await button.click();
    assert.equal(button.disabled, false);
    assert.equal(feedback.dataset.error, 'true');
    assert.match(feedback.textContent, /Could not save/);
    assert.doesNotMatch(feedback.textContent, /private path/);
  }
});

test('Connections exposes the local export and privacy notice in every interface language', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/settings.html'), 'utf8');
  const panel = html.match(/<section id="panel-connections"[\s\S]*?<\/section>/)[0];
  assert.match(panel, /id="inventory-connection-status"/);
  assert.match(panel, /id="btn-export-connection-log"[^>]*aria-describedby="connection-log-hint"/);
  assert.match(panel, /id="connection-log-hint"[^>]*>[^<]*account details, credentials and inventory contents/);
  assert.match(panel, /id="connection-export-status"[^>]*role="status"/);
  const messages = require('../src/data/connection-messages.json');
  for (const { code } of LANGUAGES) {
    const dictionary = getTranslations(code);
    for (const key of Object.keys(messages.en)) {
      assert.ok(dictionary[key]?.trim(), code + ' ' + key);
      assert.equal(dictionary[key], messages[code][key]);
    }
    assert.ok(dictionary.dockInventoryRetryHint.includes(dictionary.settingsTitle + ' → ' + dictionary.settingsConnections), code);
  }
});
