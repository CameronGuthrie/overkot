'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

const main = fs.readFileSync(path.join(__dirname, '../src/main.js'), 'utf8');

function fixture() {
  const calls = [], windows = [];
  class Window extends EventEmitter {
    constructor() {
      super();
      this.visible = false;
      this.focused = false;
      this.focusable = true;
      this.ignoresMouse = false;
      this.webContents = { send() {}, invalidate() {} };
      windows.push(this);
    }
    isDestroyed() { return false; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    isFocusable() { return this.focusable; }
    isMinimized() { return this.minimized === true; }
    setIgnoreMouseEvents(value) { this.ignoresMouse = value; calls.push(['ignore', value]); }
    setFocusable(value) { this.focusable = value; calls.push(['focusable', value]); }
    setAlwaysOnTop() {}
    setSkipTaskbar() {}
    moveTop() {}
    loadFile() { return Promise.resolve(); }
    hide() { this.visible = false; this.focused = false; calls.push(['hide']); }
    restore() { this.minimized = false; calls.push(['restore']); }
    showInactive() { this.showWindow('showInactive'); }
    show() { this.showWindow('show'); }
    showWindow(action) {
      const wasVisible = this.visible;
      this.visible = true;
      calls.push([action]);
      if (!wasVisible) this.emit('show');
    }
    focus() {
      assert.equal(this.focusable, true, 'Native focus must be enabled before requesting it');
      assert.equal(this.ignoresMouse, false, 'Update controls must be enabled before requesting focus');
      this.focused = true;
      calls.push(['focus']);
      this.emit('focus');
    }
  }
  const context = vm.createContext({ BrowserWindow: Window, path, __dirname: path.join(__dirname, '../src'),
    platformSupport: { platform: 'win32', gameConnection: true, gameFocusTracking: true },
    config: { get: (_key, fallback) => fallback }, log() {}, watchOverlayStack() {},
    attachOverlayBlurHandler(win) { win.on('show', () => run('applyOverlayMousePolicy()')); },
    refreshOverlayWindowStack() {}, raiseAlertWindows() {}, syncAlertVisibility() {}, syncWidgetWindows() {}, setLayoutEditing() {},
    overlayInteractive: false, overlayHiddenByUser: false, layoutEditing: false, registeredShortcut: 'Shift+F1',
    appStatus: 'connected', gameFocusedActive: true, gameHiddenActive: false, mainHiddenForFocus: false,
    isCollapsed: false, dockAutoHidden: false, overlayFocusRequestedAt: 0, mouseFocusGraceUntil: 0, gameFocusRequest: null,
    mainWindow: null, dockWindow: null, updateWindow: null, settingsWindow: null, tutorialWindow: null, changelogWindow: null,
    widgetsWindow: null, groupFinderWindow: null, marketWindow: null, dailyBriefWindow: null, wikiWindow: null, mapWindow: null,
    dungeonOverlayWindow: null, calendarSettingsWindow: null, widgetWindows: new Map(),
    isAnyOverlayWindowFocused: () => windows.some(win => win.isFocused()),
  });
  const run = code => vm.runInContext(code, context);
  for (const [start, end] of [
    ['function applyOverlayMousePolicy()', 'function focusOverlay()'],
    ['function startAppUpdates()', '// ─── Window creation'],
    ['function applyGameHiddenState()', 'function pushStateToRenderer()'],
  ]) {
    const offset = main.indexOf(start);
    assert.ok(offset >= 0 && main.indexOf(end, offset) > offset);
    run(main.slice(offset, main.indexOf(end, offset)));
  }
  return { calls, windows, context, run };
}

test('an automatic update waits until its controls can accept input and then shows without focus', () => {
  const f = fixture();
  f.run('createUpdateWindow(false)');
  const [win] = f.windows;
  win.emit('ready-to-show');
  assert.equal(win.visible, false, 'While the game locks passive input, avoid showing unusable controls');

  f.run('appStatus = "waiting"; applyOverlayMousePolicy()');
  assert.equal(win.visible, true);
  assert.equal(win.focused, false);
  assert.equal(win.ignoresMouse, false);
  assert.equal(f.calls.filter(([action]) => action === 'showInactive').length, 1);
  f.run('appStatus = "connected"; applyOverlayMousePolicy()');
  assert.equal(win.visible, false, 'A passive notice yields again when the game owns overlay input');
});

test('an explicit update request promotes a pending automatic window and unlocks before focus', () => {
  const f = fixture();
  f.run('createUpdateWindow(false); createUpdateWindow()');
  const [win] = f.windows;
  assert.equal(f.windows.length, 1);
  assert.equal(win.visible, false, 'Wait for the first rendered frame');
  win.emit('ready-to-show');
  assert.equal(win.visible, true);
  assert.equal(win.focused, true);
  assert.equal(win.ignoresMouse, false);
  assert.ok(f.calls.findIndex(([action, value]) => action === 'ignore' && value === false)
    < f.calls.findIndex(([action]) => action === 'show'), 'Native input styles are set before mapping');

  f.run('appStatus = "waiting"; applyGameHiddenState(); applyOverlayMousePolicy()');
  assert.equal(win.visible, true, 'Game closure does not interrupt an explicitly opened update');
  assert.equal(win.ignoresMouse, false);
});

test('interacting with an automatic update keeps it available when the game starts', () => {
  const f = fixture();
  f.run('appStatus = "waiting"; createUpdateWindow(false)');
  const [win] = f.windows;
  win.emit('ready-to-show');
  assert.equal(win.visible, true);
  assert.equal(win.focused, false);
  win.focus();

  f.run('appStatus = "connecting"; applyOverlayMousePolicy()');
  assert.equal(win.visible, true);
  assert.equal(win.ignoresMouse, false);
});

test('a ready passive updater is reused after an explicit request and its buttons stay usable', () => {
  const f = fixture();
  f.run('createUpdateWindow(false)');
  const [win] = f.windows;
  win.emit('ready-to-show');
  f.run('createUpdateWindow()');
  assert.equal(f.windows.length, 1);
  assert.equal(win.visible, true);
  assert.equal(win.focused, true);
  assert.equal(win.ignoresMouse, false);
  f.run('applyOverlayMousePolicy()');
  assert.equal(win.ignoresMouse, false, 'Game polling must not relock a manually opened utility');
});

test('a delayed update render respects an explicit overlay hide', () => {
  const f = fixture();
  f.run('createUpdateWindow(); overlayHiddenByUser = true');
  const [win] = f.windows;
  win.emit('ready-to-show');
  assert.equal(win.visible, false);
  assert.equal(win.focused, false);

  f.run('overlayHiddenByUser = false; createUpdateWindow()');
  assert.equal(f.windows.length, 1);
  assert.equal(win.visible, true);
  assert.equal(win.focused, true);
});
