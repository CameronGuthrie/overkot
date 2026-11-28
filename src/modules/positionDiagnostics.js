'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');

const MiB = 1024 * 1024;
const MAX_FILE_BYTES = 32 * MiB;
let active = null;

// Electron-builder extracts process.execPath to TEMP. The launcher supplies
// the original portable location even when a shortcut changes the working directory.
function logDirectory(env = process.env, executable = process.execPath) {
  return env.PORTABLE_EXECUTABLE_DIR || path.dirname(env.PORTABLE_EXECUTABLE_FILE || executable);
}

// Callers construct records from selected status codes and counters. Never
// pass console output, command lines, error messages, or raw game/helper data.
function logEvent(event, fields = {}) {
  const session = active;
  if (!session || session.capped) return;
  const record = (name, data) => JSON.stringify({
    time: new Date().toISOString(), sinceLaunchMs: Math.round(performance.now() - session.start), event: name, ...data,
  }) + '\n';
  if (session.stream.writableLength > 256 * 1024) {
    session.skipped++;
    return;
  }
  if (session.skipped) {
    const line = record('log.backpressure', { skippedEvents: session.skipped });
    session.stream.write(line);
    session.bytes += Buffer.byteLength(line);
    session.skipped = 0;
  }
  const line = record(event, fields);
  session.bytes += Buffer.byteLength(line);
  if (session.bytes > MAX_FILE_BYTES) {
    session.capped = true;
    session.stream.write(record('log.size-limit', { limitBytes: MAX_FILE_BYTES }));
    return;
  }
  session.stream.write(line);
}

function openDiagnostics({ directory = logDirectory(), version, revision, onError }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = path.join(directory, `overkot-position-${stamp}-${randomBytes(3).toString('hex')}.log`);
  const reportFailure = error => onError?.(error.code || 'IO_ERROR');
  let fd;
  try { fd = fs.openSync(filename, 'wx'); }
  catch (error) { reportFailure(error); return null; }
  const stream = fs.createWriteStream(filename, { fd });
  const session = { stream, start: performance.now(), bytes: 0, skipped: 0, capped: false };
  active = session;
  stream.on('error', error => {
    if (active === session) active = null;
    reportFailure(error);
  });
  const cpus = os.cpus();
  logEvent('app.start', { schema: 1, version, revision, connectionSource: 'game-process', platform: process.platform,
    osRelease: os.release(), arch: process.arch, electron: process.versions.electron, node: process.versions.node,
    cpuModel: cpus[0]?.model, logicalCpus: cpus.length, totalMemoryMiB: Math.round(os.totalmem() / MiB),
    freeMemoryMiB: Math.round(os.freemem() / MiB) });
  return filename;
}

function systemCpuTimes() {
  let total = 0, idle = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.irq + times.idle;
  }
  return { total, idle };
}

// At this cadence sampling never enters the high-frequency position path.
function startSystemSamples(getState) {
  if (!active) return () => {};
  const lag = monitorEventLoopDelay({ resolution: 100 });
  lag.enable();
  let lastTick = performance.now(), previousCpu = process.cpuUsage(), previousSystem = systemCpuTimes();
  const interval = setInterval(() => {
    if (!active || active.capped) return;
    const now = performance.now(), intervalMs = now - lastTick, cpu = process.cpuUsage();
    const cpuMs = (cpu.user - previousCpu.user + cpu.system - previousCpu.system) / 1000;
    const system = systemCpuTimes();
    const total = system.total - previousSystem.total, idle = system.idle - previousSystem.idle;
    logEvent('system.sample', { intervalMs: Math.round(intervalMs),
      systemCpuPercent: total > 0 && idle >= 0 && idle <= total ? Math.round(100 * (total - idle) / total) : null,
      appCpuPercentOfOneCore: Math.round(100 * cpuMs / intervalMs),
      appRssMiB: Math.round(process.memoryUsage.rss() / MiB), freeMemoryMiB: Math.round(os.freemem() / MiB),
      maxLoopDelayMs: Math.round(lag.max / 1e6), ...getState() });
    lastTick = now; previousCpu = cpu; previousSystem = system; lag.reset();
  }, 15000);
  interval.unref();
  return () => { clearInterval(interval); lag.disable(); };
}

function closeDiagnostics() {
  if (!active) return Promise.resolve();
  logEvent('app.quit');
  const { stream } = active;
  active = null;
  return new Promise(resolve => {
    stream.once('close', resolve);
    stream.end();
  });
}

module.exports = { logDirectory, openDiagnostics, isLogging: () => !!active && !active.capped,
  logEvent, startSystemSamples, closeDiagnostics };
