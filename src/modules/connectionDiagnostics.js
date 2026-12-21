'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { hasFreshInventory } = require('./playerIdentity');
const { version } = require('../../package.json');

// Only the active poller's live inventory establishes the dock connection.
// A short network interruption can use the same freshness window as presence.
function inventoryStatus(poller, now = Date.now()) {
  if (poller.isNonceExpired()) return 'login-required';
  const error = poller.getLastPollError();
  if (error === 'account-mismatch') return 'inventory-unavailable';
  if (hasFreshInventory(poller, now)) return 'connected';
  return error || poller.getLastSuccessfulPollAt() ? 'inventory-unavailable' : 'connecting';
}

// Never collect console output, exception text, file paths, request details,
// game log lines or inventory data. Only these fixed messages can be exported.
const statuses = {
  waiting: 'Waiting for Soulframe',
  companion: 'Companion mode',
  connecting: 'Connecting to live inventory',
  connected: 'Connected to live inventory',
  'login-required': 'Waiting for a new Soulframe login',
  'permission-denied': 'Game access blocked',
  'scan-failed': 'Could not check the game session',
  'inventory-unavailable': 'Live inventory unavailable',
};
const events = {
  ...statuses,
  'game-detected': 'Soulframe detected',
  'login-seen': 'Game login observed',
  'login-unconfirmed': 'Game login observed without a confirmed account in the game log',
  logout: 'Game logout observed',
  'process-gone': 'Soulframe closed',
  'session-pending': 'No confirmed session yet. Inventory polling has not started.',
  'helper-missing': 'Game session helper unavailable',
  'helper-timeout': 'Game session check timed out',
  'session-error': 'Game session check failed',
  polling: 'Started inventory requests',
  'cached-inventory': 'Restored a saved inventory snapshot',
  'inventory-received': 'Received live inventory',
  'session-expired': 'Inventory session expired',
  timeout: 'Inventory request timed out',
  network: 'Inventory network request failed',
  'rate-limited': 'Inventory request rate limited',
  'server-error': 'Inventory service error',
  'http-error': 'Inventory request rejected',
  'invalid-response': 'Invalid response from the inventory service',
  'invalid-inventory': 'Could not read inventory data',
  'account-mismatch': 'Inventory did not match the current session',
  'refresh-failed': 'Inventory refresh failed',
};

class ConnectionDiagnostics {
  constructor(now = Date.now) {
    this.now = now;
    this.started = now();
    this.entries = [];
    this.lastSuccess = null;
    this.successes = 0;
    this.failures = 0;
    this.checks = 0;
  }

  record(code) {
    if (typeof code !== 'string' || !Object.hasOwn(events, code)) return;
    const time = this.now();
    const last = this.entries.at(-1);
    if (last?.code === code) {
      last.end = time;
      last.count++;
      return;
    }
    this.entries.push({ code, time, count: 1 });
    if (this.entries.length > 120) this.entries.shift();
  }

  sessionCheck(error, ready) {
    this.checks++;
    if (error) {
      this.record(['permission-denied', 'process-gone', 'helper-missing', 'helper-timeout'].includes(error)
        ? error : 'session-error');
    } else if (!ready) this.record('session-pending');
  }

  pollResult({ ok, reason }) {
    if (ok) {
      this.lastSuccess = this.now();
      this.successes++;
      this.record('inventory-received');
    } else {
      this.failures++;
      this.record(typeof reason === 'string' && Object.hasOwn(events, reason) ? reason : 'refresh-failed');
    }
  }

  report(status) {
    const iso = time => new Date(time).toISOString();
    return [
      'Overkot connection log',
      `Overkot ${version} (${process.platform}, ${process.arch})`,
      `App started  ${iso(this.started)}`,
      `Exported     ${iso(this.now())}`,
      `Current status  ${Object.hasOwn(statuses, status) ? statuses[status] : 'Unknown'}`,
      `Session checks  ${this.checks}`,
      `Live inventory updates  ${this.successes}`,
      `Failed inventory requests  ${this.failures}`,
      `Last live inventory update  ${this.lastSuccess === null ? 'None this run' : iso(this.lastSuccess)}`,
      '', 'Recent events (UTC)',
      ...this.entries.map(({ code, time, count, end }) =>
        `${iso(time)}  [${code}] ${events[code]}${count > 1 ? ` (${count} times through ${iso(end)})` : ''}`),
      '',
    ].join('\n');
  }
}

function registerConnectionExport({ ipcMain, dialog, rendererRoot, getSettingsWindow, getReport, getLabel }) {
  let saving = false;
  ipcMain.handle('connections:export', async event => {
    if (saving) return { status: 'error' };
    saving = true;
    try {
      const owner = getSettingsWindow();
      if (!owner || owner.isDestroyed() || event.sender !== owner.webContents ||
          event.senderFrame !== event.sender.mainFrame ||
          path.relative(rendererRoot, fileURLToPath(event.senderFrame.url)) !== 'settings.html') return { status: 'error' };
      const label = getLabel();
      const selected = await dialog.showSaveDialog(owner, {
        title: label,
        defaultPath: `overkot-connection-${new Date().toISOString().slice(0, 19).replaceAll(':', '-')}.txt`,
        filters: [{ name: label, extensions: ['txt'] }],
      });
      if (selected.canceled || !selected.filePath) return { status: 'cancelled' };
      await fs.writeFile(selected.filePath, getReport(), { encoding: 'utf8', mode: 0o600 });
      return { status: 'saved' };
    } catch {
      return { status: 'error' };
    } finally {
      saving = false;
    }
  });
}

module.exports = { ConnectionDiagnostics, inventoryStatus, registerConnectionExport };
