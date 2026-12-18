'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { LogWatcher } = require('./logWatcher');

const SETS = {
  FallenFortress: { key: 'fallenFortress', name: 'Fallen Fortress' },
  GladesofAndurin: { key: 'gladesofAndurin', name: 'Glades of Andurin' },
  UnderCity: { key: 'underCityMidrath', name: 'Undercity' },
  UnderCityMidrath: { key: 'underCityMidrath', name: 'Undercity' },
  UnderCityAlleys: { key: 'underCityMidrath', name: 'Undercity' },
  Undercity: { key: 'underCityMidrath', name: 'Undercity' },
  Crypt: { key: 'crypt', name: 'Crypt' },
  Mines: { key: 'mines', name: 'Mines' },
  Neathuns: { key: 'neathuns', name: "Neath'uns" },
  Osc: { key: 'osc', name: 'Dungeon' },
  OdeSkyCastle: { key: 'odeSkyCastle', name: 'Ode Sky Castle' },
};
// Generators do not always live in their room-set directory. These fallbacks
// cover the current extracted index even before the remote index is cached.
const UNDERCITY_GENERATORS = new Set(['UnderCityAllTiles', 'UnderCityAlleys', 'UnderCityBaseShort', 'UnderCityCliffCave',
  'UnderCityCliffTown', 'UnderCityForge', 'UnderCityGaol', 'UnderCityGauntlet', 'UnderCityGranary', 'UnderCityManor',
  'UnderCityMill', 'UnderCityNeighbourhood', 'UnderCityTestOne', 'UnderCityTheater', 'UnderCityTreasury']);
// Only resolve the room set. The layout service still needs the exact generator's table.
const GENERATOR_SETS = new Map([
  ['/SF/Levels/Procs/UnderCityPortCity', 'UnderCityMidrath'],
  ['/SF/Levels/Procs/Quest/OrengallPupRescueUCMill', 'UnderCityMidrath'],
  ['/SF/Levels/Procs/Quest/UnderCityDemo', 'UnderCityMidrath'],
  ['/SF/Levels/Procs/Quest/UnderCityGarrenTotem', 'UnderCityMidrath'],
  ['/SF/Levels/Procs/Tales/CryptTalesWaveProcLevel', 'Crypt'],
  ['/SF/Levels/Procs/Tales/GladesTales', 'GladesofAndurin'],
  ['/SF/Levels/Procs/Tales/GladesTalesCorrupted', 'GladesofAndurin'],
  ['/SF/Levels/Procs/Tales/GladesTalesWaveProcLevel', 'GladesofAndurin'],
  ['/SF/Levels/Procs/Tales/MinesTalesLiberateProcLevel', 'Mines'],
  ['/SF/Levels/Procs/Tales/NeathunsTalesCocoonsProcLevel', 'Neathuns'],
  ['/SF/Levels/Procs/Tales/NeathunsTalesCocoonsCouncilProcLevel', 'Neathuns'],
  ['/SF/Levels/Procs/Tales/NeathunsTalesWaveCombatProcLevel', 'Neathuns'],
  ['/SF/Levels/Procs/Tales/NeathunsTalesWaveCombatCouncilProcLevel', 'Neathuns'],
]);
const LAYOUT = /(\/SF\/Levels\/Procs\/[^\s]+?)\/([A-Za-z0-9+\-]+)\.lp\b/;
const GENERATED_LAYOUT = /(?:^|\b(?:Sys|Game)\s+\[Info\]:\s*)(\/SF\/Levels\/Procs\/[^\s]+?)\/([A-Za-z0-9+\-]+)\.lp\s*$/;
const TRANSITION = /STATS (ENTER|EXIT)_LEVEL\s+(\/SF\/Levels\/\S+)/;
const BUILD_LABEL = /^(?:\s*\d+(?:\.\d+)?\s+)?Sys \[Diag\]: Build Label: (\d{4}(?:\.\d{2}){4})(?:\s|$)/;
const CLIENT_EVENT_PREFIX = /^(?:\s*\d+(?:\.\d+)?\s+)?(?:(?:Sys|Net|Game)\s+\[Info\]:\s*)?(?=StreamTrigger:|ClientImpl::StreamRegion:|StartStreamedRegion\()/;
const STREAM_TRIGGER = /^StreamTrigger: (Streaming started|Streaming complete|Destreaming started|Destreaming complete) on level (\/SF\/Levels\/\S+) layer (\d+)\.?\s*$/;
const CLIENT_STREAM = /^ClientImpl::StreamRegion:\s+(\/SF\/Levels\/Procs\/[^\s,]+\.lp),\s+layer=(\d+)\b/;
const CLIENT_STREAM_START = /^StartStreamedRegion\((\d+)\)\s*$/;
const MIDRATH_PROC = '/SF/Levels/Procs/MidrathProc';
// The Midrath base layer is logged as 0 by the trigger, 4294967295 by the
// region request/completion, and 2047 by StartStreamedRegion.
const MIDRATH_BASE_LAYERS = new Set(['0', '4294967295', '2047']);
const clientLayer = layer => MIDRATH_BASE_LAYERS.has(layer) ? '0' : layer;
const LOGOUT = /MainMenu\.lua: Main menu - LogOut\(\)|QUIT :Logged out of game/;
const LOGIN_EVENT = /^(?:\s*\d+(?:\.\d+)?\s+)?(?:\w+\s+\[Info\]:\s*)?(?:Logging in as\b|(Logged in)(?=\s|$)(?:\s+[^\r\n]{1,128}?\s+\(([a-f0-9]{24})\))?)/i;
const levelPathOf = path => {
  const clean = String(path || '').replace(/[.,]$/, '');
  // Connected sessions and some ENTER events identify the generated .lp
  // resource rather than its generator. Keep its fingerprint separate.
  return LAYOUT.exec(clean)?.[1] || clean.replace(/\.(?:level|lp)$/, '');
};

function dungeonSet(levelPath, index = null) {
  levelPath = levelPathOf(levelPath);
  const indexed = Array.isArray(index?.sets) ? index.sets.find(entry => entry && typeof entry.key === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(entry.key)
    && Array.isArray(entry.level_paths) && entry.level_paths.some(path => levelPathOf(path) === levelPath)) : null;
  if (indexed) {
    const known = Object.values(SETS).find(info => info.key === indexed.key);
    return { set: indexed.set || indexed.key, key: indexed.key, name: known?.name || indexed.set || 'Dungeon' };
  }
  const set = GENERATOR_SETS.get(levelPath) || /\/SF\/Levels\/Procs\/([^/\s]+)/.exec(levelPath)?.[1];
  if (UNDERCITY_GENERATORS.has(set) || /^\/SF\/Levels\/Procs\/Tales\/UnderCityTales[^/\s]+$/.test(levelPath)) {
    return { set: 'UnderCityMidrath', ...SETS.UnderCityMidrath };
  }
  return set && SETS[set] ? { set, ...SETS[set] } : null;
}

class DungeonWatcher {
  constructor({ onChange = () => {}, debug = false, candidates = () => LogWatcher.candidatePaths(), getIndex = () => null } = {}) {
    this.onChange = onChange; this.debug = debug; this.candidates = candidates;
    this.getIndex = getIndex; this._index = null;
    this._interval = null; this._drainTimer = null; this._filePath = null;
    this._candidateStats = new Map();
    this._state = { status: 'unknown', active: false };
    this._resetLog();
  }
  getState() { return this._replayTarget !== null ? { status: 'unknown', active: false } : { ...this._state }; }
  isPlayerAreaCurrent(processStartMs) {
    return this._replayTarget === null && Number.isFinite(processStartMs) && processStartMs > 0
      && this._lastLogActivityMs >= processStartMs;
  }
  canUseAreaWithoutAccount(processStartMs) {
    // A known log identity must be resolved by getPlayerAccountId, including
    // its check for an inventory account belonging to a different session.
    return this.isPlayerAreaCurrent(processStartMs) && !this._awaitingLogin && !this._accountId;
  }
  getAnonymousDungeonVisit(processStartMs) {
    if (!this._nameOnlyLogin || !this.isPlayerAreaCurrent(processStartMs)
      || !this._state.active || this._state.status !== 'ready') return null;
    return this._state.instanceId;
  }
  getPlayerAccountId(inventoryAccountId, processStartMs) {
    if (this._replayTarget !== null) return null;
    // Keep identity in the main process. Logs without a login record can
    // still use the live inventory account, unless a logout was observed.
    if (this._accountId === undefined) return inventoryAccountId || null;
    if (inventoryAccountId && inventoryAccountId.toLowerCase() !== this._accountId) return null;
    if (!inventoryAccountId && !this.isPlayerAreaCurrent(processStartMs)) return null;
    return this._accountId;
  }
  start() {
    if (this._interval) return;
    this._interval = setInterval(() => this._poll(), 500);
    this._poll();
  }
  stop() {
    if (this._interval) clearInterval(this._interval);
    if (this._drainTimer) clearImmediate(this._drainTimer);
    this._interval = null; this._drainTimer = null; this._filePath = null;
    this._candidateStats.clear();
    this._resetLog(); this._setState({ status: 'unknown', active: false });
  }
  _resetLog() {
    this._buildLabel = null;
    this._accountId = undefined;
    this._awaitingLogin = false;
    this._nameOnlyLogin = false;
    this._lastLogActivityMs = 0;
    this._pos = 0; this._tail = ''; this._head = Buffer.alloc(0); this._fileIdentity = null;
    this._decoder = new StringDecoder('utf8'); this._replayTarget = null; this._batching = false; this._dirty = false;
    this._fingerprints = new Map(); this._clientStreams = new Map(); this._entryIntent = null; this._location = null;
    this._entryOrdinal = 0; this._logIncarnation = 'parser-fixture';
  }
  _nextInstanceId() {
    return createHash('sha256').update(`${this._logIncarnation}:${++this._entryOrdinal}`).digest('hex').slice(0, 32);
  }
  setIndex(index) { this._index = index && Array.isArray(index.sets) ? index : null; }
  _classify(path) {
    let index = this._index;
    try { index = this.getIndex() || index; } catch { /* Cached aliases still work while the feed is unavailable. */ }
    return dungeonSet(path, index);
  }
  _clientDestination(path) {
    return path === MIDRATH_PROC ? MIDRATH_PROC : this._classify(path)?.key;
  }
  _pendingClientStream(rawLayer) {
    const pending = this._clientStreams.get(clientLayer(rawLayer));
    return pending && (pending.rawLayer === rawLayer || pending.path === MIDRATH_PROC) ? pending : null;
  }
  _setState(state) {
    if (JSON.stringify(this._state) === JSON.stringify(state)) return;
    this._state = state; this._dirty = true;
    if (!this._batching && this._replayTarget === null) this._emit();
  }
  _emit() {
    this._dirty = false;
    try { this.onChange(this.getState()); } catch { /* A renderer may have closed. */ }
  }
  _enter(info, levelPath, reset = false) {
    if (!info) return;
    const generated = levelPath && LAYOUT.exec(levelPath);
    levelPath = levelPath ? levelPathOf(levelPath) : null;
    if (generated) this._rememberLayout(levelPath, generated[2]);
    const layoutCode = generated?.[2] || (levelPath ? this._fingerprints.get(levelPath) || null : null);
    if (!reset && this._state.active && this._state.key === info.key && (!levelPath || (this._state.levelPath === levelPath
        && (!layoutCode || layoutCode === this._state.layoutCode)))) return;
    // Streaming intent, the generator path and its fingerprint arrive in separate
    // log events. Refining that destination must not start another discovery map.
    const sameEntry = !reset && this._state.active
      && ((!this._state.levelPath && this._state.key === info.key)
        || (this._state.levelPath === levelPath && (!this._state.layoutCode || !layoutCode || this._state.layoutCode === layoutCode)));
    const instanceId = sameEntry ? this._state.instanceId : this._nextInstanceId();
    this._entryIntent = info.key;
    this._setState({ status: layoutCode ? 'ready' : 'waiting', active: true, ...info, levelPath, layoutCode, instanceId,
      ...(this._buildLabel ? { buildLabel: this._buildLabel } : {}) });
  }
  _rememberLayout(levelPath, layoutCode) {
    this._fingerprints.set(levelPath, layoutCode);
    if (this._fingerprints.size > 128) this._fingerprints.delete(this._fingerprints.keys().next().value);
  }
  _selectLevel(levelPath, info) {
    if (!info) {
      this._clientStreams.clear();
      this._leave(levelPath);
      return;
    }
    const path = levelPathOf(levelPath);
    const resource = LAYOUT.exec(levelPath)?.[0];
    for (const [layer, pending] of this._clientStreams) {
      // An explicit entry supersedes an in-flight stream for a different destination.
      const matches = resource && pending.resource ? pending.resource === resource
        : pending.path === path || levelPathOf(pending.resource) === path;
      if (!matches) this._clientStreams.delete(layer);
    }
    this._enter(info, levelPath);
  }
  _leave(levelPath = null) {
    if (this._state.levelPath && this._fingerprints.get(this._state.levelPath) === this._state.layoutCode) this._fingerprints.delete(this._state.levelPath);
    this._entryIntent = null; this._location = null;
    const context = levelPath ? { levelPath: levelPathOf(levelPath), instanceId: !this._state.active && this._state.levelPath === levelPathOf(levelPath)
      ? this._state.instanceId : this._nextInstanceId() } : {};
    this._setState({ status: 'outside', active: false, ...context });
  }
  _processClientStream(line) {
    // Clients can change areas without a Lua entry event. Only consume native
    // stream messages; diagnostics can quote a resource or an earlier event.
    const prefix = CLIENT_EVENT_PREFIX.exec(line);
    if (!prefix) return;
    const message = line.slice(prefix[0].length);
    const trigger = STREAM_TRIGGER.exec(message);
    if (trigger) {
      const [, action, path, rawLayer] = trigger;
      const level = levelPathOf(path), layer = clientLayer(rawLayer);
      const pending = this._pendingClientStream(rawLayer);
      if (action === 'Streaming started') {
        this._clientStreams.delete(layer);
        const key = this._clientDestination(level);
        if (key) {
          this._clientStreams.set(layer, { path: level, key, rawLayer });
          if (this._clientStreams.size > 128) this._clientStreams.delete(this._clientStreams.keys().next().value);
        }
      } else if (action === 'Streaming complete') {
        if (pending?.started && pending.resource === path) {
          this._clientStreams.delete(layer);
          this._selectLevel(path, this._classify(path));
        }
      } else if (pending && (pending.resource === path || (!LAYOUT.test(path) && pending.path === levelPathOf(path)))) {
        this._clientStreams.delete(layer);
      }
      return;
    }
    const request = CLIENT_STREAM.exec(message);
    if (request) {
      const [, resource, rawLayer] = request;
      const level = levelPathOf(resource);
      const pending = this._pendingClientStream(rawLayer);
      if (pending && pending.resource !== resource && this._clientDestination(level) === pending.key) {
        pending.resource = resource;
        pending.started = false;
      }
      return;
    }
    const start = CLIENT_STREAM_START.exec(message);
    const pending = start && this._pendingClientStream(start[1]);
    if (pending?.resource) pending.started = true;
  }
  _processLine(line) {
    if (!line) return;
    const build = BUILD_LABEL.exec(line);
    if (build) { this._buildLabel = build[1]; return; }
    const login = LOGIN_EVENT.exec(line);
    if (login || LOGOUT.test(line)) {
      const completedLogin = !!login?.[1];
      const accountId = login?.[2]?.toLowerCase() || null;
      // A new completed login can arrive without a preceding logout. Two
      // name-only logins cannot prove continuity, even when the names match.
      const switchedAccount = completedLogin && !this._awaitingLogin && (this._accountId !== undefined || this._state.active)
        && (!accountId || this._accountId !== accountId);
      this._accountId = accountId;
      this._awaitingLogin = !completedLogin;
      this._nameOnlyLogin = completedLogin && !accountId && /^[^()\r\n]{1,128}$/.test(line.slice(login[0].length).trim());
      if (!completedLogin || switchedAccount) {
        this._fingerprints.clear(); this._clientStreams.clear(); this._leave();
      }
      return;
    }
    if (line.includes('Game session has ended')) { this._fingerprints.clear(); this._clientStreams.clear(); this._leave(); return; }
    this._processClientStream(line);
    // Destruction and prefetch messages repeat .lp paths. They are not new
    // generation events and must never bring a completed dungeon back.
    const destroyed = LAYOUT.exec(line);
    if (destroyed && /fully destroyed|Destreaming complete on level/.test(line)) {
      const layer = /\[layer=(\d+)\]/.exec(line)?.[1];
      if (this._pendingClientStream(layer)?.resource === destroyed[0]) this._clientStreams.delete(clientLayer(layer));
      if (this._fingerprints.get(destroyed[1]) === destroyed[2]) this._fingerprints.delete(destroyed[1]);
      if (this._state.active && this._state.levelPath === destroyed[1] && this._state.layoutCode === destroyed[2]) this._leave();
      return;
    }
    const layout = GENERATED_LAYOUT.exec(line);
    if (layout) {
      const info = this._classify(layout[1]);
      if (!info) return;
      this._rememberLayout(layout[1], layout[2]);
      // Preserve a generated fingerprint for a later ENTER. Only an already
      // selected player destination may consume it while streaming in.
      if (this._state.active && this._state.status === 'waiting' && this._state.levelPath === layout[1]) this._setState({ ...this._state, status: 'ready', layoutCode: layout[2] });
      return;
    }
    const transition = TRANSITION.exec(line);
    if (transition) {
      const path = levelPathOf(transition[2]), info = this._classify(path);
      if (transition[1] === 'ENTER') {
        this._selectLevel(transition[2], info);
        return;
      }
      const layoutCode = LAYOUT.exec(transition[2])?.[2];
      if (info || path === MIDRATH_PROC) {
        const exitingCode = layoutCode || (this._state.levelPath === path && this._state.layoutCode);
        for (const [layer, pending] of this._clientStreams) {
          const matches = exitingCode && pending.resource ? pending.resource === `${path}/${exitingCode}.lp`
            : pending.path === path || levelPathOf(pending.resource) === path;
          if (matches) this._clientStreams.delete(layer);
        }
      }
      if (this._state.active && info) {
        const sameLevel = this._state.levelPath ? this._state.levelPath === path : this._state.key === info.key;
        if (sameLevel && (!layoutCode || !this._state.layoutCode || this._state.layoutCode === layoutCode)) this._leave();
      } else if (!this._state.active && (this._state.levelPath === path || (!this._state.levelPath && info))) {
        // Clear only an unbound or matching area. An old dungeon can exit after Midrath entry.
        this._leave();
      }
      return;
    }
    // Background room preloads and Spot-building alone do not identify the
    // player's destination. Bind a streamed generator only after entry intent.
    const stream = /(?:Spot-building|Streaming started on level)\s+(\/SF\/Levels\/Procs\/\S+)/.exec(line);
    if (stream) {
      const path = levelPathOf(stream[1]), info = this._classify(path);
      if (info && this._state.active && !this._state.levelPath && this._entryIntent === info.key) this._enter(info, stream[1]);
      return;
    }
    const connected = /Game successfully connected to:\s*(\/SF\/Levels\/[^\]\s]+)/.exec(line);
    if (connected) {
      this._selectLevel(connected[1], this._classify(connected[1]));
      return;
    }
    // Location changes signal a fresh trip before its fingerprint is printed.
    const location = /LoadTriggers\.lua: (?:StreamTrigger location is|SetCurrentLocation:)\s+([A-Za-z0-9_]+)/.exec(line)?.[1];
    if (location) {
      const set = Object.keys(SETS).find(set => location.toLowerCase().startsWith(set.toLowerCase()));
      if (set && (location !== this._location || !this._state.active)) {
        for (const [layer, pending] of this._clientStreams) {
          if (pending.key !== SETS[set].key) this._clientStreams.delete(layer);
        }
        this._location = location; this._enter({ set, ...SETS[set] }, null, true);
      }
    }
  }
  _openActiveLog() {
    const previous = this._candidateStats;
    const previousPollMs = this._candidatePollMs;
    this._candidatePollMs = Date.now();
    const files = new Map();
    for (const filename of this.candidates()) {
      try {
        const stat = fs.statSync(filename, { throwIfNoEntry: false });
        if (stat?.isFile()) files.set(filename, stat);
      } catch { /* A candidate may be inaccessible while the game is starting. */ }
    }
    this._candidateStats = files;
    const rank = filename => {
      const before = previous.get(filename), after = files.get(filename);
      // An open game log can grow before Windows updates its last-write time.
      if (before && (before.size !== after.size || before.mtimeMs !== after.mtimeMs
          || before.ino !== after.ino || before.birthtimeMs !== after.birthtimeMs)) return 2;
      // Once an active log wins, an untouched older install must not take it
      // back on the next idle poll. New candidates still compete by timestamp.
      return Number(!files.has(this._filePath) || filename === this._filePath || !before);
    };
    const ranked = [...files.keys()].sort((a, b) => rank(b) - rank(a)
      || files.get(b).mtimeMs - files.get(a).mtimeMs
      || Number(b === this._filePath) - Number(a === this._filePath));
    for (const filename of ranked) {
      try { return { filename, fd: fs.openSync(filename, 'r'), previousStat: previous.get(filename), previousPollMs }; }
      catch { files.delete(filename); } // Metadata can be visible for a locked file.
    }
    return null;
  }
  _poll() {
    const opened = this._openActiveLog();
    const filename = opened?.filename || null;
    if (filename !== this._filePath) {
      this._filePath = filename; this._resetLog(); this._setState({ status: 'unknown', active: false });
      if (this.debug && filename) console.log('[MAP] Reading area updates from', filename);
    }
    if (!opened) return;
    const fd = opened.fd;
    let stat, buf, bytesRead;
    try {
      stat = fs.fstatSync(fd);
      const identity = [stat.dev, stat.ino, stat.birthtimeMs].join(':');
      const head = Buffer.alloc(Math.min(128, stat.size));
      const headBytes = fs.readSync(fd, head, 0, head.length, 0);
      const common = Math.min(headBytes, this._head.length);
      const replaced = stat.size < this._pos || !head.subarray(0, common).equals(this._head.subarray(0, common))
          || (this._fileIdentity !== null && this._fileIdentity !== identity);
      if (replaced) {
        this._resetLog(); this._replayTarget = stat.size; this._setState({ status: 'unknown', active: false });
      }
      const before = opened.previousStat;
      // A write observed between two polls happened after the earlier poll.
      // Opening or replacing an old log is not evidence of a new game write.
      const grew = !replaced && before && stat.size > before.size && before.dev === stat.dev
        && before.ino === stat.ino && before.birthtimeMs === stat.birthtimeMs;
      this._lastLogActivityMs = Math.max(this._lastLogActivityMs, stat.mtimeMs, grew ? opened.previousPollMs : 0);
      if (this._fileIdentity === null || this._replayTarget !== null) this._replayTarget = stat.size;
      this._fileIdentity = identity; this._head = head.subarray(0, headBytes);
      // The first header line is immutable while EE.log grows. Include file
      // identity so replacement logs cannot reuse a previous run's entry IDs.
      // Read this before parsing the first entry; replay uses the same ordinal.
      if (!this._entryOrdinal) this._logIncarnation = createHash('sha256').update(identity).update(this._head.subarray(0,
        this._head.indexOf(10) >= 0 ? this._head.indexOf(10) : this._head.length)).digest('hex');
      const toRead = Math.min(Math.max(0, stat.size - this._pos), 262144);
      buf = Buffer.alloc(toRead); bytesRead = fs.readSync(fd, buf, 0, toRead, this._pos);
    } catch { return; }
    finally { fs.closeSync(fd); }
    this._pos += bytesRead;
    const chunk = this._tail + this._decoder.write(buf.subarray(0, bytesRead));
    const newline = chunk.lastIndexOf('\n');
    this._tail = newline >= 0 ? chunk.slice(newline + 1) : chunk;
    // Keep a corrupt log line from growing without limit.
    if (this._tail.length > 65536) this._tail = '';
    this._batching = true;
    if (newline >= 0) for (const line of chunk.slice(0, newline).split('\n')) this._processLine(line.trimEnd());
    this._batching = false;
    if (this._replayTarget !== null && this._pos >= this._replayTarget) this._replayTarget = null;
    if (this._dirty && this._replayTarget === null) this._emit();
    if (this._interval && !this._drainTimer && this._pos < stat.size && bytesRead) {
      this._drainTimer = setImmediate(() => { this._drainTimer = null; this._poll(); });
    }
  }
}

module.exports = { DungeonWatcher, dungeonSet };
