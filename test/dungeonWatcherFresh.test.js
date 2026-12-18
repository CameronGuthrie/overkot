'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DungeonWatcher } = require('../src/modules/dungeonWatcher');

// Location and generated resource events from six successive EE.log visits
// on 2026-10-03, without account or session information.
const visits = [
  ['UndercityPortalSproutCave', '/SF/Levels/Procs/UnderCityCliffCave', 'KhGCACHMpRNZ3fAghiCAAQjA', 'underCityMidrath'],
  ['UndercityPortalSproutCave', '/SF/Levels/Procs/UnderCityCliffCave', 'ShGaIa5IZlKJq676AAGIIAhAEYA', 'underCityMidrath'],
  ['UndercityPortalNearTower', '/SF/Levels/Procs/UnderCityCliffTown', 'ShF45xiBqkiijMpxNZ2XU-QAGIIQACEAABGA', 'underCityMidrath'],
  ['UndercityPortalNearTower', '/SF/Levels/Procs/UnderCityCliffTown', 'SeJaAJFQ5lSJqxhhy-AkBiAAAAgCMA', 'underCityMidrath'],
  ['GladesProcEntrance', '/SF/Levels/Procs/GladesofAndurin/GladesProcLevel', 'SeXCNGh9IRWPOteCiCAIQgAI', 'gladesofAndurin'],
  ['GladesTreeEntrance', '/SF/Levels/Procs/GladesofAndurin/GladesProcLevel', 'SeHISGp8YRV2uu+AiCAIAAAI', 'gladesofAndurin'],
];
const enter = ([location, level, code]) => [
  `Script [Info]: LoadTriggers.lua: StreamTrigger location is ${location}`,
  `Script [Info]: LoadTriggers.lua: SetCurrentLocation: ${location}`,
  'Script [Info]: LoadTriggers.lua: STATS EXIT_LEVEL /SF/Levels/Procs/MidrathProc',
  `Sys [Info]: StreamTrigger: Streaming started on level ${level} layer 256.`,
  `Sys [Info]: ${level}/${code}.lp`,
  `Sys [Info]: ClientImpl::StreamRegion: ${level}/${code}.lp, layer=256, autonomous=0, prefetch=1, priority=low`,
  `Script [Info]: ProcLevelSetup.lua: STATS ENTER_LEVEL ${level}`,
];
const exit = ([, level, code]) => [
  `Script [Info]: LoadTriggers.lua: STATS EXIT_LEVEL ${level}`,
  `Game [Info]: ${level}/${code}.lp fully destroyed [layer=256]`,
  `Sys [Info]: StreamTrigger: Destreaming complete on level ${level}/${code}.lp layer 256.`,
  'Script [Info]: ProcLevelSetup.lua: STATS ENTER_LEVEL /SF/Levels/Procs/MidrathProc',
];

function logWatcher(t) {
  const root = path.resolve(__dirname, '..', '.build', 'dungeon-tests');
  fs.mkdirSync(root, { recursive: true });
  const directory = fs.mkdtempSync(path.join(root, 'fresh-'));
  const log = path.join(directory, 'EE.log');
  const changes = [];
  const watcher = new DungeonWatcher({ candidates: () => [log], onChange: state => changes.push(state) });
  fs.writeFileSync(log, 'Session started\n');
  watcher._poll();
  t.after(() => {
    watcher.stop();
    assert.equal(path.dirname(directory), root);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const append = line => { fs.appendFileSync(log, `${line}\n`); watcher._poll(); };
  return { watcher, log, changes, append };
}

test('fresh log appends resolve every successive captured visit and re-entry', t => {
  const { watcher, append } = logWatcher(t);
  for (const visit of visits) {
    enter(visit).forEach(append);
    const [, level, code, key] = visit;
    assert.equal(watcher.getState().status, 'ready');
    assert.equal(watcher.getState().levelPath, level);
    assert.equal(watcher.getState().layoutCode, code);
    assert.equal(watcher.getState().key, key);
    exit(visit).forEach(append);
    assert.equal(watcher.getState().active, false);
    assert.equal(watcher._fingerprints.has(level), false, 'exit discards the preceding instance');
  }
});

test('Preludes 17.5 aliases select the exact generated level before the index is cached', () => {
  const aliases = {
    underCityMidrath: ['UnderCityPortCity', 'Quest/UnderCityDemo', 'Quest/UnderCityGarrenTotem'],
    crypt: ['Tales/CryptTalesWaveProcLevel'],
    gladesofAndurin: ['Tales/GladesTalesWaveProcLevel'],
    mines: ['Tales/MinesTalesLiberateProcLevel'],
    neathuns: ['Tales/NeathunsTalesCocoonsProcLevel', 'Tales/NeathunsTalesCocoonsCouncilProcLevel',
      'Tales/NeathunsTalesWaveCombatProcLevel', 'Tales/NeathunsTalesWaveCombatCouncilProcLevel'],
  };
  for (const [key, paths] of Object.entries(aliases)) for (const generator of paths) {
    const watcher = new DungeonWatcher();
    const level = `/SF/Levels/Procs/${generator}`;
    watcher._processLine(`Sys [Info]: ${level}/Fresh.lp`);
    assert.equal(watcher.getState().active, false, 'a prefetch alone cannot select a map');
    watcher._processLine(`STATS ENTER_LEVEL ${level}`);
    const state = watcher.getState();
    assert.deepEqual([state.key, state.levelPath, state.layoutCode], [key, level, 'Fresh'], generator);
    watcher._processLine(`STATS ENTER_LEVEL ${level}Unknown/Other.lp`);
    assert.equal(watcher.getState().active, false, 'similar generator names are not aliases');
  }
});

// Non-host clients can finish a server-streamed region without STATS ENTER_LEVEL.
const clientLevel = '/SF/Levels/Procs/Tales/UnderCityTalesCliffCave';
const clientCode = 'KVBWICMyI6if0gEOAcA';
const clientResource = `${clientLevel}/${clientCode}.lp`;
const clientStream = [
  '373.101 Sys [Info]: StreamTrigger: Streaming started on level /SF/Levels/Procs/UnderCityBaseShort layer 256.',
  `373.403 Sys [Info]: ClientImpl::StreamRegion: ${clientResource}, layer=256, autonomous=0, prefetch=1, priority=low, 19 root types to stream`,
  '374.002 Net [Info]: StartStreamedRegion(256)',
  `374.501 Sys [Info]: StreamTrigger: Streaming complete on level ${clientResource} layer 256.`,
];

test('a completed client stream switches from Midrath to the exact generated dungeon and replays on startup', t => {
  const { watcher, log, append } = logWatcher(t);
  const world = '/SF/Levels/Procs/MidrathProc';
  append(`STATS ENTER_LEVEL ${world}`);
  const outside = watcher.getState();
  for (const line of clientStream.slice(0, -1)) {
    append(line);
    assert.deepEqual(watcher.getState(), outside);
  }
  append(`STATS EXIT_LEVEL ${world}`);
  append(clientStream.at(-1));
  const { instanceId, ...state } = watcher.getState();
  assert.match(instanceId, /^[a-f0-9]{32}$/);
  assert.deepEqual(state, { status: 'ready', active: true, set: 'UnderCityMidrath', key: 'underCityMidrath',
    name: 'Undercity', levelPath: clientLevel, layoutCode: clientCode });

  append(`STATS ENTER_LEVEL ${clientLevel}`);
  append(clientStream.at(-1));
  assert.equal(watcher.getState().instanceId, instanceId);
  const replay = new DungeonWatcher({ candidates: () => [log] });
  t.after(() => replay.stop());
  replay._poll();
  assert.deepEqual(replay.getState(), watcher.getState());

  append(`StreamTrigger: Destreaming complete on level ${clientResource} layer 256.`);
  assert.equal(watcher.getState().active, false);
  append(clientStream.at(-1));
  assert.equal(watcher.getState().active, false);
  clientStream.forEach(append);
  assert.equal(watcher.getState().layoutCode, clientCode);
  assert.notEqual(watcher.getState().instanceId, instanceId);
});

test('a client prefetch, unrelated stream, or cancelled stream cannot select a dungeon', () => {
  const [trigger, prefetch, start, complete] = clientStream;
  for (const sequence of [
    [prefetch, start, complete],
    [trigger, prefetch, complete],
    [trigger, start, complete],
    [trigger, prefetch, start.replace('256', '257'), complete],
    [trigger, prefetch, start, complete.replace(clientCode, 'OtherFingerprint')],
    [trigger, prefetch, start, `StreamTrigger: Destreaming started on level ${clientResource} layer 256.`, complete],
    [trigger, prefetch, start, `${clientResource} fully destroyed [layer=256]`, complete],
    [trigger, prefetch, start, `STATS EXIT_LEVEL ${clientLevel}`, complete],
    [trigger, prefetch, start, 'QUIT :Logged out of game', complete],
    [trigger, prefetch, start, 'STATS ENTER_LEVEL /SF/Levels/PlayerTower', complete],
  ]) {
    const watcher = new DungeonWatcher();
    sequence.forEach(line => watcher._processLine(line));
    assert.equal(watcher.getState().active, false, sequence.join('\n'));
  }
});

test('Midrath base-layer aliases require a matching completed stream in the current session', () => {
  const world = '/SF/Levels/Procs/MidrathProc', resource = world + '/WorldCode.lp';
  const trigger = `StreamTrigger: Streaming started on level ${world} layer 0.`;
  const request = `ClientImpl::StreamRegion: ${resource}, layer=4294967295, prefetch=1`;
  const start = 'StartStreamedRegion(2047)';
  const complete = `StreamTrigger: Streaming complete on level ${resource} layer 4294967295.`;
  for (const sequence of [
    [request, start, complete], [trigger, request, complete],
    [trigger, request, 'StartStreamedRegion(256)', complete],
    [trigger, request, `Net [Info]: Debug replay: ${start}`, complete],
    [trigger, request, start, `Sys [Info]: Previously observed: ${complete}`],
    [trigger, request, start, complete.replace('WorldCode', 'Other')],
    [trigger, request, start, `${resource} fully destroyed [layer=4294967295]`, complete],
    [trigger, request, start, 'StreamTrigger: Streaming started on level /SF/Levels/PlayerTower layer 0.', complete],
    [trigger, request, start, `STATS EXIT_LEVEL ${world}`, complete],
    [trigger, request, start, 'Game session has ended', complete],
    [trigger, request, start, 'STATS ENTER_LEVEL /SF/Levels/PlayerTower', complete],
    [trigger, request, start, 'LoadTriggers.lua: SetCurrentLocation: FallenFortressOne', complete],
    [trigger, request, start, ...clientStream, complete],
  ]) {
    const watcher = new DungeonWatcher();
    watcher._processLine(`STATS ENTER_LEVEL ${clientResource}`);
    for (const line of sequence) watcher._processLine(line);
    assert.notEqual(watcher.getState().levelPath, world, sequence.join('\n'));
  }
});

test('late client completion cannot replace a newer explicit dungeon entry', () => {
  const watcher = new DungeonWatcher();
  clientStream.slice(0, -1).forEach(line => watcher._processLine(line));
  watcher._processLine(`STATS ENTER_LEVEL ${clientLevel}/OtherFingerprint.lp`);
  const entry = watcher.getState();
  watcher._processLine(clientStream.at(-1));
  assert.deepEqual(watcher.getState(), entry);
  assert.equal(entry.layoutCode, 'OtherFingerprint');
});

test('destruction of an older layer does not cancel an incoming client stream for the same layout', () => {
  const watcher = new DungeonWatcher();
  watcher._processLine(`STATS ENTER_LEVEL ${clientResource}`);
  const oldEntry = watcher.getState();
  const [trigger, request, start, complete] = clientStream.map(line => line.replace('256', '257'));
  [trigger, request, `${clientResource} fully destroyed [layer=256]`, start, complete].forEach(line => watcher._processLine(line));
  assert.equal(watcher.getState().layoutCode, clientCode);
  assert.notEqual(watcher.getState().instanceId, oldEntry.instanceId);
});

test('login identity follows the current log and stays private while a historical area is replayed', t => {
  const { watcher, log } = logWatcher(t);
  const first = 'a'.repeat(24), second = 'b'.repeat(24);
  const inventory = 'c'.repeat(24);
  assert.equal(watcher.getPlayerAccountId(inventory), inventory, 'Logs with no login evidence retain the inventory fallback');
  fs.writeFileSync(log, [
    `1.0 Sys [Info]: Logged in First (${first})`, 'STATS ENTER_LEVEL /SF/Levels/PlayerTower',
    'unrelated line\n'.repeat(20000), 'Game [Info]: Logging in as Second',
    `2.0 Sys [Info]: Logged in Second (${second})`, 'STATS ENTER_LEVEL /SF/Levels/MidrathRedux', '',
  ].join('\n'));
  watcher._poll();
  assert.equal(watcher.getPlayerAccountId(inventory), null);
  watcher._poll();
  assert.equal(watcher.getPlayerAccountId(null, fs.statSync(log).mtimeMs - 1000), second);
  assert.equal(watcher.getState().levelPath, '/SF/Levels/MidrathRedux');
  assert.equal(JSON.stringify(watcher.getState()).includes(second), false);

  fs.renameSync(log, `${log}.old`);
  fs.writeFileSync(log, 'STATS ENTER_LEVEL /SF/Levels/PlayerTower\n');
  watcher._poll();
  assert.equal(watcher.getPlayerAccountId(null), null);
  assert.equal(watcher.getPlayerAccountId(inventory), inventory);
});

test('a completed login without an ID can locate the player without attributing progress to an account', t => {
  const { watcher, log, append } = logWatcher(t);
  const start = fs.statSync(log).mtimeMs - 1000;
  const oldAccount = 'a'.repeat(24), newAccount = 'b'.repeat(24);
  append('Game [Info]: Logging in as Envoy');
  assert.equal(watcher.canUseAreaWithoutAccount(start), false);
  append('STATS ENTER_LEVEL /SF/Levels/MidrathRedux');
  append('Game [Info]: Logged in Envoy');
  assert.equal(watcher.canUseAreaWithoutAccount(start), true);
  assert.equal(watcher.getState().levelPath, '/SF/Levels/MidrathRedux');
  assert.equal(watcher.getPlayerAccountId(oldAccount, start), null);
  append(`123.456 Sys [Info]: Logged in Second Envoy (${newAccount})`);
  assert.equal(watcher.getPlayerAccountId(null, start), newAccount);
  assert.equal(watcher.getPlayerAccountId(oldAccount, start), null);
  assert.equal(watcher.canUseAreaWithoutAccount(start), false);
  append('QUIT :Logged out of game');
  assert.equal(watcher.canUseAreaWithoutAccount(start), false);
  assert.equal(watcher.getState().levelPath, undefined);
});

test('cold replay resolves the current dungeon visit for a name-only login after reaching the end of the log', t => {
  const { watcher, log } = logWatcher(t);
  fs.writeFileSync(log, [
    'Game [Info]: Logged in First', ...enter(visits[0]), ...exit(visits[0]),
    'Game [Info]: Logged in Second Envoy', ...enter(visits[2]), 'unrelated activity\n'.repeat(20_000),
  ].join('\n'));
  const processStart = fs.statSync(log).mtimeMs - 1000;
  const replay = new DungeonWatcher({ candidates: () => [log] });
  t.after(() => replay.stop());
  for (const reader of [watcher, replay]) {
    reader._poll();
    assert.equal(reader.getAnonymousDungeonVisit(processStart), null, 'intermediate visits stay hidden during replay');
    reader._poll();
    const visit = reader.getAnonymousDungeonVisit(processStart);
    assert.match(visit, /^[a-f0-9]{32}$/);
    assert.equal(reader.getState().layoutCode, visits[2][2]);
    assert.equal(reader.getPlayerAccountId('a'.repeat(24), processStart), null);
    assert.equal(reader.getAnonymousDungeonVisit(null), null);
    assert.equal(reader.getAnonymousDungeonVisit(Date.now() + 60_000), null);
    reader._poll();
    assert.equal(reader.getAnonymousDungeonVisit(processStart), visit);
  }
  assert.equal(replay.getAnonymousDungeonVisit(processStart), watcher.getAnonymousDungeonVisit(processStart));
});

test('anonymous dungeon visits require a completed name-only login and new entry evidence after switching', t => {
  const { watcher, log, append } = logWatcher(t);
  const start = fs.statSync(log).mtimeMs - 1000;
  const visit = () => watcher.getAnonymousDungeonVisit(start);
  const enterSameDungeon = () => enter(visits[0]).forEach(append);
  enterSameDungeon(); assert.equal(visit(), null, 'no login record');
  append('Game [Info]: Logged in First');
  assert.equal(visit(), null, 'a dungeon entry from before the login cannot identify the new visit');
  for (const incomplete of ['Logging in as First', 'Logged in', 'Logged in First (invalid)']) {
    append('Game [Info]: ' + incomplete); enterSameDungeon(); assert.equal(visit(), null);
  }
  append('Game [Info]: Logged in First'); assert.equal(visit(), null);
  enterSameDungeon(); const firstVisit = visit(); assert.ok(firstVisit);
  append('Game [Info]: Logged in First');
  assert.equal(visit(), null, 'a direct login invalidates the current entry even with the same name');
  enterSameDungeon(); const secondVisit = visit(); assert.ok(secondVisit); assert.notEqual(secondVisit, firstVisit);
  append(`Game [Info]: Logged in Known (${'a'.repeat(24)})`);
  assert.equal(visit(), null); assert.equal(watcher.getState().active, false);
  enterSameDungeon(); assert.equal(visit(), null, 'account-owned visits stay separate');
  append('Game [Info]: Logged in Third'); assert.equal(visit(), null);
  enterSameDungeon(); assert.ok(visit());
  exit(visits[0]).forEach(append); assert.equal(visit(), null);
  enterSameDungeon(); assert.ok(visit());
  append('QUIT :Logged out of game'); enterSameDungeon(); assert.equal(visit(), null);
});

test('log-only ownership requires a verified process start and current-file activity; rotation discards growth evidence', t => {
  const { watcher, log } = logWatcher(t);
  const first = 'a'.repeat(24), second = 'b'.repeat(24);
  const startMs = Date.now() - 10000;
  const stale = `1.0 Sys [Info]: Logged in First (${first})\nSTATS ENTER_LEVEL /SF/Levels/PlayerTower\n`;
  fs.renameSync(log, `${log}.original`);
  fs.writeFileSync(log, stale);
  fs.utimesSync(log, 1000, 1000);
  watcher._poll();
  assert.equal(watcher.getPlayerAccountId(null, startMs), null);
  assert.equal(watcher.getPlayerAccountId(first, startMs), first, 'A current inventory account independently identifies its owner');
  fs.appendFileSync(log, 'game activity\n');
  fs.utimesSync(log, 1000, 1000);
  watcher._poll();
  assert.equal(watcher.getPlayerAccountId(null, startMs), first);
  assert.equal(watcher.getPlayerAccountId(null, null), null);
  assert.equal(watcher.getPlayerAccountId(null, Date.now() + 10000), null);
  watcher._poll();
  assert.equal(watcher.getPlayerAccountId(null, startMs), first, 'An idle poll preserves real growth evidence');
  fs.renameSync(log, `${log}.replaced`);
  fs.writeFileSync(log, stale.replace(first, second) + 'longer historical log\n'.repeat(6));
  fs.utimesSync(log, 1000, 1000);
  watcher._poll();
  assert.equal(watcher.getPlayerAccountId(null, startMs), null);
});

test('fresh generation split over polling boundaries waits for the complete line', t => {
  const { watcher, log, append } = logWatcher(t);
  const [, level, code] = visits[0];
  append(`Script [Info]: ProcLevelSetup.lua: STATS ENTER_LEVEL ${level}`);
  assert.equal(watcher.getState().status, 'waiting');
  const line = `1224.491 Sys [Info]: ${level}/${code}.lp`;
  const split = line.indexOf(code) + 6;
  fs.appendFileSync(log, line.slice(0, split));
  watcher._poll();
  assert.equal(watcher.getState().layoutCode, null);
  fs.appendFileSync(log, line.slice(split));
  watcher._poll();
  assert.equal(watcher.getState().layoutCode, null);
  fs.appendFileSync(log, '\n');
  watcher._poll();
  assert.equal(watcher.getState().layoutCode, code);
  assert.equal(watcher.getState().status, 'ready');
});

test('startup replay and incremental appends finish on the same fresh generated instance', t => {
  const { watcher, log } = logWatcher(t);
  const lines = visits.flatMap((visit, i) => [...enter(visit), ...(i < visits.length - 1 ? exit(visit) : [])]);
  fs.appendFileSync(log, `${lines.join('\n')}\n`);
  watcher._poll();
  const replay = new DungeonWatcher({ candidates: () => [log] });
  t.after(() => replay.stop());
  replay._poll();
  assert.deepEqual(replay.getState(), watcher.getState());
  assert.equal(replay.getState().layoutCode, visits.at(-1)[2]);
});

test('returning to Midrath before the old dungeon exits preserves the world entry across relaunch', t => {
  const { watcher, log, changes, append } = logWatcher(t);
  const [, level, code] = visits[0];
  const world = '/SF/Levels/Procs/MidrathProc';
  append(`STATS ENTER_LEVEL ${level}/${code}.lp`);
  append(`STATS ENTER_LEVEL ${world}`);
  const entry = watcher.getState();
  assert.equal(entry.levelPath, world);
  const changeCount = changes.length;
  append(`STATS EXIT_LEVEL ${level}/${code}.lp`);
  assert.deepEqual(watcher.getState(), entry);
  assert.equal(changes.length, changeCount);

  const replay = new DungeonWatcher({ candidates: () => [log] });
  t.after(() => replay.stop());
  replay._poll();
  assert.deepEqual(replay.getState(), entry);
  append(`STATS EXIT_LEVEL ${world}`);
  assert.equal(watcher.getState().levelPath, undefined);
});

test('connected and ENTER generated resource paths resolve their generator and explicit fingerprint', () => {
  const [, level, code, key] = visits[0];
  for (const line of [
    `21.985 Sys [Info]: ===[ Game successfully connected to: ${level}/${code}.lp ]===`,
    `Script [Info]: ProcLevelSetup.lua: STATS ENTER_LEVEL ${level}/${code}.lp`,
  ]) {
    const watcher = new DungeonWatcher();
    watcher._processLine(line);
    assert.equal(watcher.getState().levelPath, level);
    assert.equal(watcher.getState().layoutCode, code);
    assert.equal(watcher.getState().status, 'ready');
    assert.equal(watcher.getState().key, key);
    watcher._processLine(`STATS ENTER_LEVEL ${level}`);
    assert.equal(watcher.getState().layoutCode, code, 'subsequent generator-only entry retains the connected instance');
  }
});

test('an explicit generated ENTER overrides a cached prefetch and stale generated EXIT cannot end it', () => {
  const [, level, first] = visits[0], second = visits[1][2];
  const watcher = new DungeonWatcher();
  watcher._processLine(`Sys [Info]: ${level}/${first}.lp`);
  watcher._processLine(`STATS ENTER_LEVEL ${level}/${second}.lp`);
  assert.equal(watcher.getState().layoutCode, second);
  watcher._processLine(`STATS EXIT_LEVEL ${level}/${first}.lp`);
  assert.equal(watcher.getState().active, true);
  watcher._processLine(`Game [Info]: ${level}/${first}.lp fully destroyed [layer=256]`);
  assert.equal(watcher.getState().active, true);
  watcher._processLine(`STATS EXIT_LEVEL ${level}/${second}.lp`);
  assert.equal(watcher.getState().active, false);
  assert.equal(watcher._fingerprints.has(level), false);
});

test('generated resource paths use exact index aliases when the generator has an unknown family', () => {
  const level = '/SF/Levels/Procs/Quest/FutureCrypt';
  const watcher = new DungeonWatcher({ getIndex: () => ({ sets: [{ key: 'crypt', set: 'Crypt', level_paths: [level] }] }) });
  watcher._processLine(`Game successfully connected to: ${level}/Abc+123-XYZ.lp ]===`);
  assert.equal(watcher.getState().key, 'crypt');
  assert.equal(watcher.getState().levelPath, level);
  assert.equal(watcher.getState().layoutCode, 'Abc+123-XYZ');
});

test('instance IDs survive destination refinements and change after identical-layout re-entry', () => {
  const watcher = new DungeonWatcher();
  const [location, level, code] = visits[0];
  watcher._processLine(`LoadTriggers.lua: SetCurrentLocation: ${location}`);
  const instance = watcher.getState().instanceId;
  assert.match(instance, /^[a-f0-9]{32}$/);
  for (const line of enter(visits[0]).slice(1)) {
    watcher._processLine(line);
    assert.equal(watcher.getState().instanceId, instance);
  }
  assert.equal(watcher.getState().layoutCode, code);
  exit(visits[0]).forEach(line => watcher._processLine(line));
  enter(visits[0]).forEach(line => watcher._processLine(line));
  assert.notEqual(watcher.getState().instanceId, instance);
  assert.equal(watcher.getState().levelPath, level);
  assert.equal(watcher.getState().layoutCode, code);
});

test('log replay retains entry IDs and physical replacement gives a new incarnation', t => {
  const { watcher, log, append } = logWatcher(t);
  enter(visits[0]).forEach(append);
  const first = watcher.getState().instanceId;
  const replay = new DungeonWatcher({ candidates: () => [log] });
  t.after(() => replay.stop()); replay._poll();
  assert.equal(replay.getState().instanceId, first);
  const text = fs.readFileSync(log, 'utf8');
  fs.renameSync(log, `${log}.old`); fs.writeFileSync(log, text);
  watcher._poll();
  assert.notEqual(watcher.getState().instanceId, first);
  const secondReplay = new DungeonWatcher({ candidates: () => [log] });
  t.after(() => secondReplay.stop()); secondReplay._poll();
  assert.equal(secondReplay.getState().instanceId, watcher.getState().instanceId);
});

test('outside context distinguishes the overworld from the tower and logout clears it', () => {
  const watcher = new DungeonWatcher();
  watcher._processLine('STATS ENTER_LEVEL /SF/Levels/MidrathRedux');
  const world = watcher.getState();
  assert.equal(world.active, false); assert.equal(world.levelPath, '/SF/Levels/MidrathRedux');
  assert.match(world.instanceId, /^[a-f0-9]{32}$/);
  watcher._processLine('Game successfully connected to: /SF/Levels/MidrathRedux');
  assert.equal(watcher.getState().instanceId, world.instanceId);
  watcher._processLine('STATS EXIT_LEVEL /SF/Levels/MidrathRedux');
  assert.equal(watcher.getState().levelPath, undefined);
  watcher._processLine('STATS ENTER_LEVEL /SF/Levels/MidrathRedux');
  assert.notEqual(watcher.getState().instanceId, world.instanceId);
  watcher._processLine('STATS ENTER_LEVEL /SF/Levels/PlayerTower');
  assert.equal(watcher.getState().levelPath, '/SF/Levels/PlayerTower');
  assert.notEqual(watcher.getState().instanceId, world.instanceId);
  watcher._processLine('MainMenu.lua: Main menu - LogOut()');
  assert.deepEqual(watcher.getState(), { status: 'outside', active: false });
});
