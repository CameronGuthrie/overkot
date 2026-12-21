/**
 * Inventory poller – fetches timer data from the Soulframe API.
 * Port of Rust inventory.rs
 */

const { ApiClient } = require('./apiClient');
const fs = require('fs');
const { INVENTORY_CACHE_PATH } = require('./appPaths');
const { deriveCacheKey, encryptData, decryptData } = require('./fileEncryption');
const { dailyAffiliationProgress } = require('./affiliationProgress');
const { inventoryMatchesAccount } = require('./playerIdentity');

const API_FAILURES = new Set(['timeout', 'network', 'rate-limited', 'server-error', 'http-error', 'invalid-response']);

// New players may have no items. Require at least one recognizable section or
// balance, so an error object or an account ID alone cannot replace a snapshot.
function hasInventoryData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  return ['PlayerLevel', 'DailyAffiliation', 'DailyAffiliationOde', 'RegularCredits', 'PremiumCredits']
    .some(key => Number.isSafeInteger(data[key]) && data[key] >= 0)
    || ['ExpiryTimeTrackers', 'Affiliations', 'PendingRecipes', 'Consumables', 'MiscItems', 'Ancestors',
      'Melee', 'LongGuns', 'Pistols', 'Suits', 'XPInfo', 'RawUpgrades', 'Upgrades', 'KubrowPets']
      .some(key => Array.isArray(data[key]));
}

class InventoryPoller {
  /**
   * @param {string} accountId
   * @param {string} nonce
   * @param {boolean} debug
   * @param {(session: InventoryPoller, accountId: string) => boolean} canReadProfile
   * @param {(result: {ok: boolean, reason?: string}) => void} [onPollResult] Receives only safe outcome codes.
   */
  constructor(accountId, nonce, debug = false, canReadProfile = () => false, onPollResult) {
    this.accountId = accountId;
    this.nonce = nonce;
    this.debug = debug;
    this._onPollResult = onPollResult;
    this.api = new ApiClient({ canReadProfile: id => canReadProfile(this, id) });
    /** @type {Array<{tag: string, expiryTime: number}>} */
    this._timers = [];
    /** @type {{earned: number|null, remaining: number, cap: number|null}|null} */
    this._dailyAffiliation = null;
    /** @type {{earned: number|null, remaining: number, cap: number|null}|null} */
    this._dailyAffiliationOde = null;
    /** @type {Array<{tag: string, standing: number, title: number, initiated: boolean}>|null} */
    this._factions = null;
    /** @type {object|null} Full raw inventory response for future feature use */
    this._rawInventory = null;
    this._inventoryFromCache = false;
    this._running = false;
    this._timeoutId = null;
    this._nonceExpired = false;
    this._lastSuccessfulPollAt = 0;
    this._lastPollError = '';
    this._inventorySavedAt = 0;
    this._pendingPoll = null;
    this._generation = 0;
    this._cacheKey = deriveCacheKey();

    // Try to restore cached timers from disk
    this._loadCache();
  }

  _log(...args) {
    if (!this.debug) return;
    const d = new Date(); const ts = `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}:${String(d.getSeconds()).padStart(2,'0')}.${String(d.getMilliseconds()).padStart(3,'0')}`;
    console.log(`[${ts}][POLLER]`, ...args);
  }

  /** Generate a random polling interval between 2 and 7 seconds (in ms). */
  _randomInterval() {
    return (2 + Math.random() * 5) * 1000;
  }

  /** Start polling in the background. */
  start() {
    if (this._running || this._nonceExpired) return;
    this._lastSuccessfulPollAt = 0;
    this._lastPollError = '';
    this._running = true;
    this._log('Starting inventory polling');
    this._tick(); // immediate first poll
  }

  /** Stop polling. */
  stop() {
    this._running = false;
    this._generation++;
    this._pendingPoll = null;
    if (this._timeoutId) clearTimeout(this._timeoutId);
  }

  /** Get a snapshot of current timers. */
  getTimers() {
    return [...this._timers];
  }

  /** Get daily affiliation progress, including the exact server balance. */
  getDailyAffiliation() {
    return this._dailyAffiliation;
  }

  /** Get daily Ode progress, with its independent server balance. */
  getDailyAffiliationOde() {
    return this._dailyAffiliationOde;
  }

  /** Get processed faction standings (only initiated factions). */
  getFactions() {
    return this._factions;
  }

  /** Returns true if the API reported the nonce is no longer valid. */
  isNonceExpired() {
    return this._nonceExpired;
  }

  getLastSuccessfulPollAt() {
    return this._lastSuccessfulPollAt;
  }

  getLastPollError() {
    return this._lastPollError;
  }

  /** Timestamp of the displayed inventory, including a restored disk snapshot. */
  getInventorySavedAt() {
    return this._inventorySavedAt;
  }

  /** One explicit refresh, shared with an in-flight background poll. */
  refreshNow() {
    if (!this._running || this._nonceExpired) {
      return Promise.resolve({ ok: false, reason: 'session-unavailable' });
    }
    return this._requestInventory();
  }

  _requestInventory() {
    if (this._pendingPoll) return this._pendingPoll;
    const generation = this._generation;
    this._pendingPoll = this._fetchInventory(generation).finally(() => {
      if (generation === this._generation) this._pendingPoll = null;
    });
    return this._pendingPoll;
  }

  _pollResult(reason = '') {
    this._lastPollError = reason;
    this._log(reason ? `Inventory poll failed (${reason})` : 'Inventory received');
    // Keep diagnostic detail separate from the existing manual refresh contract.
    try { this._onPollResult?.(reason ? { ok: false, reason } : { ok: true }); }
    catch { this._log('Could not report inventory status'); }
    if (!reason) return { ok: true };
    return { ok: false, reason: reason === 'session-expired' ? reason : 'refresh-failed' };
  }

  async _fetchInventory(generation = this._generation) {
    let result;
    try {
      result = await this.api.fetchInventory(this.accountId, this.nonce);
    } catch { /* Exception messages can include the full request URL. */ }
    if (!this._running || generation !== this._generation) return { ok: false, reason: 'session-unavailable' };
    const reason = result?.reason;
    if (result?.nonceExpired || reason === 'session-expired') {
      this._nonceExpired = true;
      this.stop();
      return this._pollResult('session-expired');
    }
    if (!result?.data || reason) {
      return this._pollResult(API_FAILURES.has(reason) ? reason : 'refresh-failed');
    }
    if (!hasInventoryData(result.data)) return this._pollResult('invalid-inventory');
    if (Object.hasOwn(result.data, 'AccountId') && !inventoryMatchesAccount(result.data, this.accountId)) {
      // Later network failures cannot restore an earlier owner's live status.
      this._lastSuccessfulPollAt = 0;
      return this._pollResult('account-mismatch');
    }
    try {
      this._processInventory(result.data);
    } catch { return this._pollResult('invalid-inventory'); }
    this._lastSuccessfulPollAt = this._inventorySavedAt;
    return this._pollResult();
  }

  // ─── Internal ──────────────────────────────────────────
  async _tick() {
    if (!this._running) return;
    const generation = this._generation;
    await this._requestInventory();

    if (this._running && generation === this._generation) {
      const interval = this._randomInterval();
      this._log(`Next poll in ${(interval / 1000).toFixed(1)}s`);
      this._timeoutId = setTimeout(() => this._tick(), interval);
    }
  }

  /**
   * Process an inventory response into timer entries.
   * Mirrors Rust start_inventory_polling() logic.
   * @param {object} inv
   */
  _processInventory(inv) {
    const nowSecs = Math.floor(Date.now() / 1000);
    const timers = [];

    // Tags to ignore (not useful as visible timers)
    const IGNORED_TAGS = new Set([
      'OrengallQuest',
    ]);

    // 1. ExpiryTimeTrackers (server-provided timers)
    //    Only keep timers that haven't expired yet (+ 60s grace so "Ready"
    //    is briefly visible before the entry disappears on the next poll).
    if (Array.isArray(inv.ExpiryTimeTrackers)) {
      for (const t of inv.ExpiryTimeTrackers) {
        if (IGNORED_TAGS.has(t.Tag)) continue;
        if (t.ExpiryTime > nowSecs - 60) {
          timers.push({ tag: t.Tag, expiryTime: t.ExpiryTime });
        }
      }
    }

    // 2. WevetSeed cooldown from Consumables array
    if (Array.isArray(inv.Consumables)) {
      for (const item of inv.Consumables) {
        if (item.ItemType === '/SF/Types/Items/Consumables/WevetSeed') {
          const oid = item.LastAdded?.$oid;
          if (oid) {
            const pickupTime = InventoryPoller._extractTimestampFromOid(oid);
            if (pickupTime) {
              const expiry = pickupTime + (12 * 3600); // 12-hour cooldown
              if (expiry > nowSecs) {
                timers.push({ tag: 'NextRefill', expiryTime: expiry });
              }
            }
          }
          break;
        }
      }
    }

    // 3. LastSyndicateSwapTime
    if (inv.LastSyndicateSwapTime?.$date?.$numberLong) {
      const tsMs = parseInt(inv.LastSyndicateSwapTime.$date.$numberLong, 10);
      if (!isNaN(tsMs)) {
        const expiry = Math.floor(tsMs / 1000) + 1; // 1 second (reduced from 7 days)
        if (expiry > nowSecs) {
          timers.push({ tag: 'LastSyndicateSwapTime', expiryTime: expiry });
        }
      }
    }

    // 4. PendingRecipes (foundry crafts)
    if (Array.isArray(inv.PendingRecipes)) {
      for (const recipe of inv.PendingRecipes) {
        const rawName = recipe.ItemType || '';
        const baseName = rawName.split('/').pop() || rawName;
        const itemName = baseName
          .replace(/RecipeItem$/, '')
          .replace(/Blueprint$/, '')
          .replace(/Recipe$/, '');

        const tsMs = recipe.CompletionDate?.$date?.$numberLong;
        if (tsMs) {
          const expiry = Math.floor(parseInt(tsMs, 10) / 1000);
          if (expiry > nowSecs) {
            timers.push({ tag: `PendingRecipe:${itemName}`, expiryTime: expiry });
          }
        }
      }
    }

    // 5. Both server values are REMAINING balances. The allowance depends on
    // the player's rank; keep the exact balance even when the rank is missing.
    const dailyAffiliation = dailyAffiliationProgress(inv);
    const dailyAffiliationOde = dailyAffiliationProgress(inv, 'DailyAffiliationOde');

    // 6. Affiliations (faction standing). Keep all entries so non-initiated
    //    syndicates (e.g. OdeSyndicate / Ode Infamy) can be tracked too.
    //    Renderers filter by tag.
    const factions = Array.isArray(inv.Affiliations) ? inv.Affiliations.map(a => ({
      tag: a.Tag,
      standing: a.Standing || 0,
      title: a.Title || 0,
      initiated: a.Initiated === true,
    })) : null;

    // Commit only after every derived value has been read successfully.
    this._timers = timers;
    this._dailyAffiliation = dailyAffiliation;
    this._dailyAffiliationOde = dailyAffiliationOde;
    this._factions = factions;
    this._rawInventory = inv;
    this._inventoryFromCache = false;
    this._inventorySavedAt = Date.now();
    this._saveCache();
  }

  /** Save current timers to disk (encrypted) */
  _saveCache() {
    try {
      const data = {
        timers: this._timers,
        dailyAffiliation: this._dailyAffiliation,
        dailyAffiliationOde: this._dailyAffiliationOde,
        factions: this._factions,
        rawInventory: this._rawInventory,
        accountId: this.accountId,
        savedAt: this._inventorySavedAt || Date.now(),
      };
      const plaintext = JSON.stringify(data);
      const encrypted = encryptData(plaintext, this._cacheKey);
      fs.writeFileSync(INVENTORY_CACHE_PATH, encrypted);
    } catch {
      this._log('Cache save failed');
    }
  }

  /** Load timers from encrypted disk cache (if still valid) */
  _loadCache() {
    try {
      if (!fs.existsSync(INVENTORY_CACHE_PATH)) return;
      const encrypted = fs.readFileSync(INVENTORY_CACHE_PATH);
      const plaintext = decryptData(encrypted, this._cacheKey);
      if (!plaintext) {
        this._log('Cache decryption failed (wrong machine or corrupted)');
        return;
      }
      const data = JSON.parse(plaintext);
      if (data.accountId && data.accountId !== this.accountId) return;
      if (Array.isArray(data.timers)) {
        const nowSecs = Math.floor(Date.now() / 1000);
        // Only restore timers that haven't expired
        this._timers = data.timers.filter(t => t.expiryTime > nowSecs);
        if (this._timers.length > 0) {
          this._log('Restored cached timers');
        }
      }
      if (Array.isArray(data.factions)) {
        this._factions = data.factions;
      }
      if (data.accountId === this.accountId && data.rawInventory && typeof data.rawInventory === 'object') {
        this._rawInventory = data.rawInventory;
        // Old cached earned totals used a fixed cap. Recalculate from the
        // original server balances rather than restoring those stale totals.
        this._dailyAffiliation = dailyAffiliationProgress(data.rawInventory);
        this._dailyAffiliationOde = dailyAffiliationProgress(data.rawInventory, 'DailyAffiliationOde');
        this._inventoryFromCache = true;
        this._inventorySavedAt = Number.isFinite(data.savedAt) ? data.savedAt : 0;
      }
    } catch {
      this._log('Cache load failed');
    }
  }

  /** @returns {object|null} Full raw inventory response */
  getRawInventory() {
    return this._rawInventory;
  }

  isInventoryCached() {
    return this._inventoryFromCache;
  }

  /**
   * Extract Unix timestamp from a MongoDB ObjectId string.
   * First 8 hex chars encode creation time.
   * @param {string} oid
   * @returns {number|null}
   */
  static _extractTimestampFromOid(oid) {
    if (!oid || oid.length < 8) return null;
    const ts = parseInt(oid.substring(0, 8), 16);
    return isNaN(ts) ? null : ts;
  }
}

/**
 * Load cached timers from disk without needing an account/nonce.
 * Used at app startup to show stale-but-valid timers before login.
 * @returns {object} Timers and progress recalculated from the saved inventory.
 */
function loadCachedTimers() {
  const empty = { timers: [], dailyAffiliation: null, dailyAffiliationOde: null, factions: null, rawInventory: null };
  try {
    if (!fs.existsSync(INVENTORY_CACHE_PATH)) return empty;
    const key = deriveCacheKey();
    const encrypted = fs.readFileSync(INVENTORY_CACHE_PATH);
    const plaintext = decryptData(encrypted, key);
    if (!plaintext) return empty;
    const data = JSON.parse(plaintext);
    const result = { ...empty, accountId: typeof data.accountId === 'string' ? data.accountId : null };
    if (Array.isArray(data.timers)) {
      const nowSecs = Math.floor(Date.now() / 1000);
      result.timers = data.timers.filter(t => t.expiryTime > nowSecs);
    }
    if (Array.isArray(data.factions)) {
      result.factions = data.factions;
    }
    if (data.rawInventory && typeof data.rawInventory === 'object') {
      result.rawInventory = data.rawInventory;
      result.dailyAffiliation = dailyAffiliationProgress(data.rawInventory);
      result.dailyAffiliationOde = dailyAffiliationProgress(data.rawInventory, 'DailyAffiliationOde');
    }
    return result;
  } catch { /* ignore corrupt/missing cache */ }
  return empty;
}

module.exports = { InventoryPoller, loadCachedTimers };
