'use strict';

const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { validateRoot, validateMatrix } = require('./dungeonRootAlignment');
const { normalizeWorldDropsMessage } = require('./worldDrops');
const { logEvent, isLogging } = require('./positionDiagnostics');

const HELPER = 'overkot-position-reader.exe';
const LINUX_HELPER = 'overkot-position-reader';
const finite = value => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e6;
const vector = value => value && ['x', 'y', 'z'].every(key => finite(value[key]));
const STATUSES = new Set(['searching', 'tracking', 'unsupported-build', 'profile-mismatch', 'process-gone',
  'permission-denied', 'wrong-process', 'not-found', 'unavailable', 'scan-failed', 'scan-incomplete', 'ambiguous', 'invalid-arguments']);
const TERMINAL_STATUSES = new Set([...STATUSES].filter(status => !['searching', 'tracking'].includes(status)));
const MAX_LINE_BYTES = 32768;
const MAX_CARRY_BYTES = 131072;
const MAX_DUNGEON_ROOTS = 32;
const MAX_DUNGEON_FRAMES = 64;
const UNIX_EPOCH_TICKS = 621355968000000000n;
const PASS_BYTE_COUNTS = ['bytesScanned', 'plannedScanBytes', 'skippedDeviceBytes'];
const DIAGNOSTIC_STAGES = new Set(['opening-process', 'hashing-image', 'validating-profile', 'planning-pass',
  'scanning-slice', 'slice-finished', 'retry-wait', 'system-error']);
const DIAGNOSTIC_COUNTS = ['helperElapsedMs', 'sliceMs', 'plannedRegions', 'shortReads', 'failedReads',
  'slowestChunkMs', 'candidateCount', 'deferredCount', 'retryMs', 'systemErrorCode', 'bytesScanned',
  'regionQueryMs', 'regionQueryCalls', 'bufferCopyMs', 'bufferInspectMs', 'yieldMs', 'bufferCopyCalls', 'helperCpuMs',
  'mappedCopyMs', 'mappedBytesScanned'];
const SPAWN_ERRORS = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOMEM', 'EMFILE', 'ENFILE', 'EAGAIN', 'UNKNOWN']);

function validatedRoots(value, legacy) {
  const roots = Array.isArray(value) && value.length <= MAX_DUNGEON_ROOTS ? value.map(validateRoot).filter(Boolean) : null;
  const byPath = new Map(), conflicts = new Set();
  for (const root of [...(roots || []), ...(legacy ? [legacy] : [])]) {
    if (conflicts.has(root.levelPath)) continue;
    const previous = byPath.get(root.levelPath);
    if (previous && (previous.layoutCode !== root.layoutCode || previous.matrix.some((number, index) => number !== root.matrix[index]))) {
      byPath.delete(root.levelPath); conflicts.add(root.levelPath);
    } else if (!previous) byPath.set(root.levelPath, root);
  }
  return { single: legacy && !conflicts.has(legacy.levelPath) ? legacy : null,
    multiple: roots ? [...new Set(roots.map(root => root.levelPath))].filter(level => byPath.has(level)).map(level => byPath.get(level)) : null };
}

function helperPath({ resourcesPath = process.resourcesPath, defaultApp = process.defaultApp,
  exists = fs.existsSync, root = path.resolve(__dirname, '..', '..'), platform = process.platform } = {}) {
  const name = platform === 'linux' ? LINUX_HELPER : HELPER;
  if (resourcesPath && !defaultApp) return path.join(resourcesPath, 'bin', name);
  const development = path.join(root, '.build', 'bin', name);
  try { if (exists(development)) return development; } catch { /* Fall back to the checked asset location. */ }
  return path.join(root, 'assets', 'bin', name);
}

function parseMessage(line, now = Date.now()) {
  if (typeof line !== 'string' || Buffer.byteLength(line) > MAX_LINE_BYTES) return null;
  let value; try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if (value.type === 'reader-diagnostic' && DIAGNOSTIC_STAGES.has(value.stage)) {
    const fields = { stage: value.stage };
    for (const key of DIAGNOSTIC_COUNTS) {
      if (Number.isSafeInteger(value[key]) && value[key] >= 0) fields[key] = value[key];
    }
    return { type: 'reader-diagnostic', fields };
  }
  if (value.type === 'phase' && ['checking-game-image', 'enumerating-regions'].includes(value.phase)) {
    return { type: 'phase', phase: value.phase };
  }
  if (value.type === 'status' && STATUSES.has(value.status)) {
    const start = typeof value.processStartUtcTicks === 'string' && /^[1-9]\d{0,18}$/.test(value.processStartUtcTicks)
      && BigInt(value.processStartUtcTicks) <= 3155378975999999999n ? value.processStartUtcTicks : null;
    const hash = typeof value.moduleHash === 'string' && /^[a-f0-9]{64}$/.test(value.moduleHash) ? value.moduleHash : null;
    const result = { type: 'status', status: value.status, processStartUtcTicks: start, moduleHash: hash };
    // These counters apply to one discovery pass, including any resumed slices.
    if (['searching', 'scan-incomplete', 'tracking', 'not-found', 'ambiguous'].includes(value.status)) {
      for (const key of PASS_BYTE_COUNTS) {
        if (Number.isSafeInteger(value[key]) && value[key] >= 0) result[key] = value[key];
      }
      if (value.scanCompleted === true && ['tracking', 'not-found', 'ambiguous'].includes(value.status)) result.scanCompleted = true;
    }
    if ((value.status === 'searching' || value.status === 'scan-incomplete')
      && Number.isInteger(value.scanProgress) && value.scanProgress >= 0 && value.scanProgress < 100) {
      result.scanProgress = value.scanProgress;
    }
    return result;
  }
  if (value.type === 'world-drops') return normalizeWorldDropsMessage(value, now);
  if (value.type !== 'pose' || value.source !== 'memory' || !vector(value.position)
    || !Number.isSafeInteger(value.timestamp) || value.timestamp <= 0
    || !Number.isSafeInteger(now) || value.timestamp > now + 1000 || value.timestamp < now - 2000) return null;
  // Unknown orientation remains unknown; never manufacture facing from velocity.
  if (value.heading !== null && (typeof value.heading !== 'number' || !Number.isFinite(value.heading) || Math.abs(value.heading) > 360)) return null;
  const heading = value.heading === null ? null : ((value.heading % 360) + 360) % 360;
  // A missing or malformed optional dungeon root never invalidates a verified
  // world pose. Only the strict shared validator may add map-alignment data.
  // A packet using final room-frame telemetry cannot fall back to an earlier
  // loading-slot transform, including when its optional cloud is rejected.
  const hasFrames = Object.hasOwn(value, 'dungeonFrames');
  const { single: dungeonRoot, multiple: dungeonRoots } = hasFrames ? { single: null, multiple: null }
    : validatedRoots(value.dungeonRoots, validateRoot(value.dungeonRoot));
  let dungeonFrames = null;
  const capturedAt = value.dungeonFramesTimestamp;
  if (Array.isArray(value.dungeonFrames) && value.dungeonFrames.length <= MAX_DUNGEON_FRAMES
    && Number.isSafeInteger(capturedAt) && capturedAt > 0 && capturedAt <= now && capturedAt >= now - 2000
    && capturedAt <= value.timestamp + 100 && capturedAt >= value.timestamp - 2000) {
    const unique = new Map();
    for (const frame of value.dungeonFrames) {
      if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.source !== 'level-info') continue;
      const matrix = validateMatrix(frame.matrix);
      if (matrix) unique.set(JSON.stringify(matrix), { source: 'level-info', matrix });
    }
    dungeonFrames = [...unique.values()];
  }
  return { type: 'pose', source: 'memory', sampledAt: value.timestamp,
    position: { x: value.position.x, y: value.position.y, z: value.position.z }, heading,
    ...(dungeonRoot ? { dungeonRoot } : {}), ...(dungeonRoots ? { dungeonRoots } : {}),
    ...(dungeonFrames ? { dungeonFrames, dungeonFramesTimestamp: capturedAt } : {}) };
}

class PlayerMemoryReader extends EventEmitter {
  constructor({ executable, spawnImpl = spawn, exists = fs.existsSync, platform = process.platform, now = Date.now, log = logEvent } = {}) {
    super(); Object.assign(this, { executable: executable ?? helperPath({ exists, platform }), spawnImpl, exists, platform, now, log });
    this.child = null; this.epoch = 0; this.pid = null; this.session = null; this.identity = null;
    this.processStartMs = null;
    this.run = null;
    this.lastSampleAt = null; this.lastDropSampleAt = null; this.lastStatus = null;
  }
  _status(status, session = this.session, scanProgress, completedPass = false) {
    const next = { status, trackingSession: session };
    if (scanProgress !== undefined) next.scanProgress = scanProgress;
    const changed = this.lastStatus?.status !== status;
    const notify = JSON.stringify(next) !== JSON.stringify(this.lastStatus);
    if (notify) this.lastStatus = next;
    if (this.logging && (changed || completedPass)) this.log('reader.status', { status, ...this.getLogDiagnostics() });
    if (notify) this.emit('status', next);
  }
  start(pid) {
    if (this.child && this.pid === pid) return;
    this.stop();
    this.logging = this.log !== logEvent || isLogging();
    if (!['win32', 'linux'].includes(this.platform)) { this._status('unsupported-platform'); return; }
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) { this._status('process-gone'); return; }
    try { if (!this.exists(this.executable)) { this._status('helper-unavailable'); return; } }
    catch { this._status('helper-unavailable'); return; }
    this.pid = pid; const epoch = ++this.epoch, startedAt = this.now();
    this.log('reader.launch', {});
    const spawnFailure = error => this.log('reader.spawn-error', { code: SPAWN_ERRORS.has(error?.code) ? error.code : 'unknown' });
    let child;
    try { child = this.spawnImpl(this.executable, ['--pid', String(pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (error) { spawnFailure(error); this.pid = null; this._status('unavailable'); return; }
    if (!child || typeof child.once !== 'function' || typeof child.stdout?.on !== 'function') {
      this.pid = null; try { child?.kill?.(); } catch { /* Best-effort cleanup. */ }
      this._status('unavailable'); return;
    }
    this.run = { startedAt, endedAt: null, phase: 'starting-reader', pass: {},
      completedPasses: 0, firstPoseMs: null, lastOutputAt: null, nativeStage: null, rejectedFrames: 0, ignoredPoses: 0 };
    this.child = child; this._status('searching');
    let carry = '';
    let exited = false;
    let loggedGameBuild = false;
    const current = () => epoch === this.epoch && this.child === child;
    const finish = status => {
      if (!current()) return;
      this.epoch++; this.child = null; this.pid = null; this.session = null; this.identity = null;
      this.processStartMs = null;
      this.run.endedAt ??= this.now();
      this.lastSampleAt = null; this.lastDropSampleAt = null;
      this._status(status, null);
    };
    const protocolFailure = reason => {
      if (!current()) return;
      this.log('reader.protocol-error', { reason });
      finish('unavailable');
      try { child.kill?.(); } catch { /* The failed child may already have exited. */ }
    };
    const onData = chunk => {
      if (!current()) return;
      if (typeof chunk !== 'string' && !Buffer.isBuffer(chunk)) { protocolFailure('invalid-chunk'); return; }
      if (this.logging) this.run.lastOutputAt = this.now();
      carry += String(chunk);
      let end;
      while ((end = carry.indexOf('\n')) >= 0) {
        if (!current()) return;
        const frame = carry.slice(0, end); carry = carry.slice(end + 1);
        // Cap individual frames, including completed lines in a larger chunk.
        if (Buffer.byteLength(frame) > MAX_LINE_BYTES) { protocolFailure('frame-too-long'); return; }
        const line = frame.trim();
        const message = parseMessage(line, this.now());
        if (!message) { if (this.logging) this.run.rejectedFrames++; continue; }
        if (message.type === 'reader-diagnostic') {
          this.run.nativeStage = message.fields.stage;
          this.log('reader.native-stage', message.fields);
          continue;
        }
        if (exited && !(message.type === 'status' && TERMINAL_STATUSES.has(message.status))) continue;
        if (message.type === 'phase') {
          this.run.phase = message.phase;
          if (message.phase === 'enumerating-regions') this.run.pass = {};
          this.log('reader.phase', { phase: message.phase });
          this._status('searching', null);
        } else if (message.type === 'status') {
          this.run.phase = message.status;
          if (this.logging && !loggedGameBuild && message.moduleHash) {
            loggedGameBuild = true;
            this.log('reader.game-build', { gameImageSha256Prefix: message.moduleHash.slice(0, 12) });
          }
          for (const key of PASS_BYTE_COUNTS) {
            if (message[key] !== undefined) this.run.pass[key] = message[key];
          }
          if (message.scanCompleted) this.run.completedPasses++;
          const identity = message.processStartUtcTicks && message.moduleHash
            ? createHash('sha256').update(`${pid}:${message.processStartUtcTicks}:${message.moduleHash}`).digest('hex') : null;
          if (identity !== this.identity) {
            this.lastSampleAt = null; this.lastDropSampleAt = null;
            this.processStartMs = identity ? Number(BigInt(message.processStartUtcTicks) - UNIX_EPOCH_TICKS) / 10000 : null;
          }
          this.identity = identity;
          this.session = message.status === 'tracking' ? identity : null;
          this._status(message.status === 'tracking' && !identity ? 'unavailable' : message.status,
            this.session, message.scanProgress, message.scanCompleted);
        } else if (message.type === 'world-drops') {
          if (this.session && this.lastStatus?.status === 'tracking'
            && (this.lastDropSampleAt === null || message.sampledAt > this.lastDropSampleAt)) {
            this.lastDropSampleAt = message.sampledAt;
            this.emit('world-drops', { ...message, trackingSession: this.session });
          }
        } else if (this.session && this.lastStatus?.status === 'tracking'
          && (this.lastSampleAt === null || message.sampledAt > this.lastSampleAt)) {
          this.lastSampleAt = message.sampledAt;
          if (this.run.firstPoseMs === null) {
            this.run.firstPoseMs = Math.max(0, this.now() - this.run.startedAt);
            this.log('reader.first-pose', { elapsedMs: this.run.firstPoseMs, completedPasses: this.run.completedPasses });
          }
          this.emit('pose', { ...message, trackingSession: this.session });
        } else if (this.logging) this.run.ignoredPoses++;
      }
      if (current() && Buffer.byteLength(carry) > MAX_CARRY_BYTES) protocolFailure('partial-frame-too-long');
    };
    // Register spawn failure handling before touching child streams.
    child.once('error', error => {
      if (!current()) return;
      spawnFailure(error);
      finish('unavailable');
      try { child.kill?.(); } catch { /* A failed spawn has no running process. */ }
    });
    child.once('exit', (code, signal) => {
      if (!current()) return;
      // The process is gone, but its final status can still be buffered in stdout.
      exited = true;
      this.run.endedAt = this.now();
      if (this.logging) this.log('reader.exit', { code: Number.isInteger(code) ? code : null, signal: /^SIG[A-Z]+$/.test(signal) ? signal : null,
        ...this.getLogDiagnostics() });
      this.session = null;
      this.processStartMs = null;
    });
    child.once('close', () => {
      if (!current()) return;
      finish(TERMINAL_STATUSES.has(this.lastStatus?.status) ? this.lastStatus.status : 'process-gone');
    });
    try {
      // Root refresh has one fixed command. Pipe closure must not terminate the
      // app or disturb an otherwise valid character telemetry stream.
      child.stdin?.on?.('error', () => {});
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', onData);
      // Drain diagnostics without copying process output into app logs or renderers.
      child.stderr?.on('data', () => {});
    } catch { protocolFailure('stream-setup'); }
  }
  refreshRoots() {
    const input = this.child?.stdin;
    if (!this.child || !this.session || this.lastStatus?.status !== 'tracking'
      || typeof input?.write !== 'function' || input.destroyed === true || input.writable === false || input.writableEnded === true) return false;
    try {
      // write(false) means queued with backpressure, not rejected.
      input.write('refresh-roots\n'); return true;
    } catch { return false; }
  }
  stop() {
    if (this.logging && this.child) this.log('reader.stop', this.getLogDiagnostics());
    this.epoch++; const child = this.child; this.child = null; this.pid = null; this.session = null;
    this.run = null;
    this.identity = null; this.processStartMs = null; this.lastSampleAt = null; this.lastDropSampleAt = null;
    try { child?.kill(); } catch { /* Already exited. */ }
    this._status('stopped', null);
  }
  getState() { return this.lastStatus || { status: 'stopped', trackingSession: null }; }
  getLogDiagnostics() {
    const run = this.run;
    return { ...this.getDiagnostics(), nativeStage: run?.nativeStage ?? null,
      lastReaderOutputAgoMs: run?.lastOutputAt != null ? Math.max(0, this.now() - run.lastOutputAt) : null,
      rejectedFrames: run?.rejectedFrames ?? 0, ignoredPoses: run?.ignoredPoses ?? 0 };
  }
  getDiagnostics() {
    const state = this.getState(), run = this.run;
    return { readerRunning: !!this.child && run?.endedAt === null, readerStage: state.status === 'searching' && run ? run.phase : state.status,
      readerElapsedSeconds: run ? Math.max(0, Math.floor(((run.endedAt ?? this.now()) - run.startedAt) / 1000)) : null,
      firstReaderPoseMs: run?.firstPoseMs ?? null, scanProgressPercent: state.scanProgress ?? null,
      latestPassBytesRead: run?.pass.bytesScanned ?? null, plannedScanBytes: run?.pass.plannedScanBytes ?? null,
      skippedDeviceBytes: run?.pass.skippedDeviceBytes ?? null, completedPasses: run?.completedPasses ?? 0 };
  }
}

module.exports = { PlayerMemoryReader, parseMessage, helperPath, HELPER, LINUX_HELPER, MAX_LINE_BYTES, MAX_CARRY_BYTES, MAX_DUNGEON_ROOTS, MAX_DUNGEON_FRAMES };
