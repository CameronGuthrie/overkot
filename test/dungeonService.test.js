'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DungeonMap } = require('../src/modules/dungeonMap');
const table = require('./fixtures/underCityCliffCave.json');
const cliffTown = require('./fixtures/underCityCliffTown.json');
const glades = require('./fixtures/gladesProcLevel.json');

const state = code => ({ active: true, set: 'UnderCityMidrath', key: 'underCityMidrath',
  levelPath: table.level_path, layoutCode: code });
const document = { rooms: [...table.spawns, ...table.components].map(entry => ({ room: entry.room,
  outline: [{ closed: true, points: [[0, 0], [10, 0], [10, 10], [0, 10]] }] })) };

test('concurrent layout requests upgrade cached legacy tables before the scheduled data check', async () => {
  let version = 'old', forced = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const legacy = { ...table }; delete legacy.serialization;
  const manager = {
    getInfo: () => ({ version }), ensureAsset: async () => {},
    checkForUpdates: async options => {
      if (options?.force) { forced++; await gate; version = 'new'; }
    },
    readJSON: key => key.endsWith('/rooms.json') ? document
      : key.endsWith('/layouts.json') ? { layouts: [version === 'old' ? legacy : table] } : null,
  };
  const maps = new DungeonMap({ dataManager: manager });
  const scenes = [maps.getSnapshot(state('KhGCACHMpRNZ3fAghiCAAQjA')),
    maps.getSnapshot(state('ShGaIa5IZlKJq676AAGIIAhAEYA'))];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(forced, 1, 'Concurrent layout requests share the early metadata refresh');
  release();
  const results = await Promise.all(scenes);
  assert.deepEqual(results.map(scene => [scene.version, scene.mode, scene.rooms.length]),
    [['new', 'placed', 8], ['new', 'placed', 9]]);
  for (const scene of results) assert.deepEqual(scene.missingRooms, []);
});

test('an offline metadata upgrade returns no rooms without repeated forced requests', async () => {
  let forced = 0;
  const legacy = { ...table }; delete legacy.serialization;
  const manager = { getInfo: () => ({ version: 'old' }), ensureAsset: async () => {},
    checkForUpdates: async options => { if (options?.force) { forced++; return { error: 'offline' }; } },
    readJSON: key => key.endsWith('/rooms.json') ? document : key.endsWith('/layouts.json') ? { layouts: [legacy] } : null };
  const maps = new DungeonMap({ dataManager: manager });
  for (let i = 0; i < 2; i++) {
    const scene = await maps.getSnapshot(state('KhGCACHMpRNZ3fAghiCAAQjA'));
    assert.equal(scene.mode, 'unavailable'); assert.deepEqual(scene.rooms, []); assert.equal(scene.bounds, null);
  }
  assert.equal(forced, 1);
});

test('a supported but outdated table gets one shared update check after decode failure', async () => {
  const stale = { ...table, components: table.components.slice(0, -1) };
  let version = 'before', forced = 0;
  const service = new DungeonMap({ dataManager: {
    getInfo: () => ({ version }), ensureAsset: async () => {},
    checkForUpdates: async options => { if (options?.force) { forced++; version = 'after'; } },
    readJSON: key => key.endsWith('/layouts.json') ? { layouts: [version === 'before' ? stale : table] }
      : key.endsWith('/rooms.json') ? document : null,
  } });
  const [scene, layout] = await Promise.all([service.getSnapshot(state('KhGCACHMpRNZ3fAghiCAAQjA')),
    service.getLayoutSnapshot(state('ShGaIa5IZlKJq676AAGIIAhAEYA'))]);
  assert.equal(forced, 1);
  assert.deepEqual([scene.version, scene.mode, scene.rooms.length], ['after', 'placed', 8]);
  assert.deepEqual([layout.version, layout.status, layout.rooms.length], ['after', 'ready', 9]);
});

test('a verified offline fallback never pins a stale layout or outlines under the current manifest', async () => {
  const visit = state('KhGCACHMpRNZ3fAghiCAAQjA');
  const layoutKey = 'dungeons/underCityMidrath/layouts.json', roomKey = 'dungeons/underCityMidrath/rooms.json';
  const files = { [layoutKey]: { sha256: 'previous' }, [roomKey]: { sha256: 'old-geometry' } };
  const expected = { [layoutKey]: { sha256: 'current' }, [roomKey]: { sha256: 'new-geometry' } };
  const previous = { ...table, spawns: [{ ...table.spawns[0], room: 'PreviousEntrance' }] };
  const manager = {
    state: { files }, manifest: { files: expected },
    getInfo: () => ({ version: 'unchanged' }), checkForUpdates: async () => {},
    ensureAsset: async key => files[key]?.sha256,
    isCurrentAsset: (key, file) => expected[key]?.sha256 === file,
    readJSON(key) {
      if (key === layoutKey) return { layouts: [files[key] === expected[key] ? table : previous] };
      if (key === roomKey && files[key] === expected[key]) return document;
      if (key === roomKey) return { rooms: [...document.rooms, previous.spawns[0]].map(({ room }) =>
        ({ room, outline: [{ points: [[0, 0], [2, 2]] }] })) };
      return null;
    },
  };
  const service = new DungeonMap({ dataManager: manager });
  const old = await service.getSnapshot(visit);
  assert.equal(old.rooms[0].room, 'PreviousEntrance');
  assert.equal(old.version, service.getVersion(visit));
  assert.deepEqual(old.missingRooms, []);
  files[layoutKey] = expected[layoutKey];
  const upgraded = await service.getLayoutSnapshot(visit);
  assert.notEqual(upgraded.version, old.version);
  assert.equal(upgraded.rooms[0].room, table.spawns[0].room);
  const partial = await service.getSnapshot(visit);
  assert.equal(partial.rooms[0].room, table.spawns[0].room);
  assert.deepEqual(partial.rooms[0].outline[0].points[1], [2, 2]);
  files[roomKey] = expected[roomKey];
  const current = await service.getSnapshot(visit);
  assert.equal(current.version, 'unchanged');
  assert.deepEqual(current.rooms[0].outline[0].points[1], [10, 0]);
});

test('a retired room object refreshes the graph before current outlines are drawn', async () => {
  const previous = { ...table, spawns: [{ ...table.spawns[0], room: 'PreviousEntrance' }] };
  let version = 'previous';
  const service = new DungeonMap({ dataManager: {
    getInfo: () => ({ version }), checkForUpdates: async () => {},
    ensureAsset: async key => { if (key.endsWith('/rooms.json')) version = 'current'; },
    readJSON: key => key.endsWith('/layouts.json') ? { layouts: [version === 'previous' ? previous : table] }
      : key.endsWith('/rooms.json') ? document : null,
  } });
  const scene = await service.getSnapshot(state('KhGCACHMpRNZ3fAghiCAAQjA'));
  assert.equal(scene.version, 'current');
  assert.equal(scene.rooms[0].room, table.spawns[0].room);
  assert.deepEqual(scene.missingRooms, []);
});

test('every generator can upgrade a legacy table and resolve a fresh instance', async () => {
  for (const [freshTable, key, code, expectedCount] of [
    [cliffTown, 'underCityMidrath', 'ShF45xiBqkiijMpxNZ2XU-QAGIIQACEAABGA', 13],
    [glades, 'gladesofAndurin', 'SeXCNGh9IRWPOteCiCAIQgAI', 10],
  ]) {
    let version = 'old', forced = 0;
    const legacy = { ...freshTable }; delete legacy.serialization;
    const rooms = { rooms: [...freshTable.spawns, ...freshTable.components].map(entry => ({ room: entry.room,
      outline: [{ closed: true, points: [[0, 0], [10, 0], [10, 10], [0, 10]] }] })) };
    const manager = { getInfo: () => ({ version }), ensureAsset: async () => {},
      checkForUpdates: async options => { if (options?.force) { forced++; version = 'new'; } },
      readJSON: path => path.endsWith('/rooms.json') ? rooms
        : path.endsWith('/layouts.json') ? { layouts: [version === 'old' ? legacy : freshTable] } : null };
    const result = await new DungeonMap({ dataManager: manager }).getSnapshot({ active: true, key,
      levelPath: freshTable.level_path, layoutCode: code });
    assert.equal(forced, 1); assert.equal(result.version, 'new');
    assert.equal(result.mode, 'placed'); assert.equal(result.rooms.length, expectedCount);
    assert.deepEqual(result.missingRooms, []);
  }
});

test('re-entering a generator replaces the previous instance with the fresh route', async () => {
  const document = { rooms: [...cliffTown.spawns, ...cliffTown.components].map(entry => ({ room: entry.room,
    outline: [{ closed: true, points: [[0, 0], [10, 0], [10, 10], [0, 10]] }] })) };
  const manager = { getInfo: () => ({ version: 'feed' }), ensureAsset: async () => {}, checkForUpdates: async () => {},
    readJSON: key => key.endsWith('/rooms.json') ? document : key.endsWith('/layouts.json') ? { layouts: [cliffTown] } : null };
  const map = new DungeonMap({ dataManager: manager });
  const state = { active: true, key: 'underCityMidrath', levelPath: cliffTown.level_path };
  const first = await map.getSnapshot({ ...state, layoutCode: 'ShF45xiBqkiijMpxNZ2XU-QAGIIQACEAABGA' });
  assert.equal(first.mode, 'placed'); assert.equal(first.rooms.length, 13);
  assert.equal((await map.getSnapshot({ active: false })).reason, 'outside');
  const waiting = await map.getSnapshot({ ...state, layoutCode: null });
  assert.equal(waiting.reason, 'waiting'); assert.deepEqual(waiting.rooms, []);
  const next = await map.getSnapshot({ ...state, layoutCode: 'SeJaAJFQ5lSJqxhhy-AkBiAAAAgCMA' });
  assert.equal(next.mode, 'placed'); assert.equal(next.rooms.length, 10);
  assert.notDeepEqual(first.rooms.map(room => room.room), next.rooms.map(room => room.room));
});
