'use strict';

const path = require('node:path');
const { configureOverlayWorkspace } = require('./overlayWindowPolicy');
const { windowMessages } = require('./localization');
const { fontStack } = require('./appearance');

const REMINDER_DURATION_MS = 60_000;

/** Position the startup reminder on the dock's display, including negative displays. */
function reminderPlacement(dock, display, edge = 'bottom', prominent = false) {
  const width = Math.min(520, display.width), height = Math.min(224, display.height);
  if (prominent) {
    const x = Math.round(display.x + (display.width - width) / 2);
    const y = Math.round(display.y + (display.height - height) / 5);
    return { bounds: { x, y, width, height }, edge: 'center', arrowOffset: 0 };
  }
  const vertical = edge === 'left' || edge === 'right';
  const anchor = { x: dock.x + (vertical ? dock.width / 2 : 28),
    y: dock.y + (vertical ? 28 : dock.height / 2) };
  let x = vertical ? (edge === 'left' ? dock.x + dock.width : dock.x - width) : anchor.x - 28;
  let y = vertical ? anchor.y - 28 : (edge === 'top' ? dock.y + dock.height : dock.y - height);
  x = Math.round(Math.max(display.x, Math.min(display.x + display.width - width, x)));
  y = Math.round(Math.max(display.y, Math.min(display.y + display.height - height, y)));
  const arrowOffset = Math.max(18, Math.min((vertical ? height : width) - 18,
    vertical ? anchor.y - y : anchor.x - x));
  return { bounds: { x, y, width, height }, edge, arrowOffset };
}

function interactionPlacement(dock, display, edge) {
  const width = Math.min(440, display.width), height = Math.min(84, display.height);
  const x = Math.round(display.x + (display.width - width) / 2);
  const top = edge === 'top' ? dock.y + dock.height : display.y;
  // Leave the expanded dungeon's corner controls clear on narrower displays.
  const topInset = display.width < 900 ? 64 : 8;
  const y = Math.min(top + topInset, display.y + display.height - height);
  return { bounds: { x, y, width, height }, edge: 'center', arrowOffset: 0 };
}

/** A one-time launch hint or an event-driven reminder during persistent interaction. */
function createFocusReminder({ BrowserWindow, platformSupport, getDockBounds, getDisplay,
  getEdge, getHotkey, getWarning = () => '', getLanguage = () => 'en', getFontFamily = () => 'system', canShow, durationMs = REMINDER_DURATION_MS,
  prominent = false, persistent = false, onRaised = () => {},
  rendererDirectory = path.join(__dirname, '..', 'renderer'),
  schedule = setTimeout, cancel = clearTimeout, poll = setInterval, stopPoll = clearInterval }) {
  let win = null, armed = false, dismissed = false, ready = false, expiry = null, monitor = null;
  let lastBounds = '', lastState = '';

  function dismiss() {
    dismissed = true;
    if (expiry !== null) cancel(expiry);
    if (monitor !== null) stopPoll(monitor);
    expiry = monitor = null;
    if (win && !win.isDestroyed()) win.destroy();
    win = null;
  }

  function refresh() {
    if (!armed || dismissed) return;
    if (!canShow()) {
      if (win && !win.isDestroyed() && win.isVisible()) win.hide();
      return;
    }
    const placement = persistent ? interactionPlacement(getDockBounds(), getDisplay(), getEdge())
      : reminderPlacement(getDockBounds(), getDisplay(), getEdge(), prominent);
    if (!win) {
      ready = false;
      lastBounds = lastState = '';
      win = new BrowserWindow({ ...placement.bounds, frame: false, transparent: true,
        show: false, focusable: false, skipTaskbar: true, resizable: false, movable: false,
        hasShadow: false, alwaysOnTop: true,
        ...(platformSupport.platform === 'linux' ? { type: 'dock' } : {}),
        webPreferences: { preload: path.join(rendererDirectory, 'focus-reminder-preload.js'),
          contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      win.setIgnoreMouseEvents(true);
      win.setAlwaysOnTop(true, 'screen-saver');
      configureOverlayWorkspace(win, platformSupport);
      if (platformSupport.platform !== 'win32') win.setVisibleOnAllWorkspaces(true);
      const created = win;
      win.once('ready-to-show', () => { if (win === created) { ready = true; refresh(); } });
      win.once('closed', () => {
        if (win !== created) return;
        win = null;
        if (!persistent && !dismissed) dismiss();
      });
      win.loadFile(path.join(rendererDirectory, 'focus-reminder.html'));
    }
    if (!ready || win.isDestroyed()) return;
    const nextBounds = JSON.stringify(placement.bounds);
    if (nextBounds !== lastBounds) { win.setBounds(placement.bounds); lastBounds = nextBounds; }
    const keys = persistent ? ['overlayInteractionReminder'] : ['focusReady', 'focusUnavailable', 'focusTrayHint', 'tourAppFocusBody'];
    const messages = windowMessages(getLanguage(), keys);
    const state = { edge: placement.edge, arrowOffset: placement.arrowOffset,
      hotkey: getHotkey(), warning: getWarning(), persistent, font: fontStack(getFontFamily(), messages.locale), ...messages };
    const nextState = JSON.stringify(state);
    if (nextState !== lastState) {
      win.webContents.send('focus-reminder:state', state);
      lastState = nextState;
    }
    const needsShow = !win.isVisible();
    if (needsShow) win.showInactive();
    // Avoid reordering the active reminder every time the overlay state refreshes.
    if (needsShow || !persistent) {
      win.moveTop();
      onRaised();
    }
    if (!persistent && expiry === null) expiry = schedule(dismiss, durationMs);
  }

  return {
    start() {
      if (armed || dismissed) return;
      armed = true;
      if (!persistent) {
        monitor = poll(refresh, 500);
        monitor?.unref?.();
      }
      refresh();
    },
    refresh, dismiss, dispose: dismiss,
  };
}

module.exports = { REMINDER_DURATION_MS, reminderPlacement, createFocusReminder };
