'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DungeonWatcher } = require('../src/modules/dungeonWatcher');
const { DungeonMap } = require('../src/modules/dungeonMap');
const { layoutForBuild } = require('../src/modules/dungeonLayoutCompatibility');
const { fitDungeonFrames } = require('../src/modules/dungeonFrameAlignment');

// Glades Tale captured on 2026.12.17.16.37. Keep only the door transforms
// referenced by this route in either revision of the compact table.
const levelPath = '/SF/Levels/Procs/Tales/GladesTalesCorrupted';
const code = 'KGWKCJUHkW7cFAAaUGA';
const build = '2026.12.17.16.37';
const component = (room, ...doors) => ({ room, portals: doors.map(([x, y, z, nx, nz]) =>
  ({ position: [x, y, z], normal: [nx, 0, nz] })) });
const components = Array.from({ length: 27 }, (_, i) => ({ room: 'unused' + i, portal_count: 1 }));
components[1] = component('GoAxIntCorruptedWaterHole', [-103,-1,-65,-1,0], [78,-5.5,-112,0,-1], [-22,18.8,55,0,1], [109,9.3,9,1,0]);
components[2] = component('GoAxStreamingExitA', [16.5,4.25,7.75,1,0]);
components[10] = component('GoAxConCorruptedCrossRoad', [-44,11,0,-1,0], [49,11,3.25,1,0], [5.5,29.5,49,0,1], [5,34,-49,0,-1]);
components[12] = component('GoAxConCorruptedCaveA', [34,3.5,59.5,0,1], [0,7,-4,0,-1], [74.5,9,16,1,0]);
components[15] = component('GoAxExitCave', [25,-16,1,1,0], [-15.5,-15.75,1.25,-1,0]);
components[16] = component('GoAxSpawnGlade', [-73,2,43,-1,0], [-15.5,31,78.5,0,1], [59.5,31,35,1,0], [0,9.75,-9.75,0,-1]);
components[17] = component('GoAxSpawnCorruptedRuins', [-15.05,21.3,83.5,0,1], [60.5,4,48.85,1,0], [-76,38.75,38.75,-1,0], [11.75,10,-9.75,0,-1]);
components[22] = component('GoAxDeadendSpring', [-37,7,0,-1,0]);
components[23] = component('GoAxDeadendCorruptedDen', [-42,31.25,14.25,-1,0]);
const legacy = { level_path: levelPath, set: 'GladesofAndurin', components, index_bits: 5,
  spawns: [component('GoAxStreamingTileA', [0,3.5,-26,0,-1])], caps: Array(10).fill('seal'),
  serialization: { format: 'tree-caps-attachments-v1', attachment_type_bits: 3,
    attachment_counts: [2, 0, 0, 0, 0], cinematic_count: 0, backdrop_count: 1 } };
const frames = [[100,996,-50,0], [111.75,989.5,-85.75,2], [47.25,986.5,-134.5999,-1], [-33.75,996.5,42.9,-1],
  [-137.75,985.8,26.4,1], [-138.75,1012.8,95.4001,1], [-145.25,992.8,127.4001,1], [-28.5,974.55,193.9001,-1]]
  .map(([x, y, z, turn]) => {
    const c = Math.cos(turn * Math.PI / 2), s = Math.sin(turn * Math.PI / 2);
    return { source: 'level-info', matrix: [c,0,-s,0, 0,1,0,0, s,0,c,0, x,y,z,1] };
  });

test('replayed 17.5 Glades Tale selects the current rooms and verifies all eight live frames with a legacy feed', async () => {
  const watcher = new DungeonWatcher();
  const enter = () => {
    watcher._processLine(`3348.978 Sys [Info]: ${levelPath}/${code}.lp`);
    watcher._processLine(`3351.726 Script [Info]: ProcLevelSetup.lua: STATS ENTER_LEVEL ${levelPath}`);
    return watcher.getState();
  };
  watcher._processLine(`0.017 Sys [Diag]: Build Label: ${build} Retail Windows x64 [Stripped]`);
  const state = enter();
  assert.equal(state.buildLabel, build);
  const geometry = { rooms: [...legacy.spawns, ...components].map(({ room }) =>
    ({ room, outline: [{ points: [[0, 0], [1, 1]] }] })) };
  const service = new DungeonMap({ dataManager: {
    getInfo: () => ({ version: 'cached' }), ensureAsset: async () => {}, checkForUpdates: async () => {},
    readJSON: key => key.endsWith('/layouts.json') ? { layouts: [legacy] } : key.endsWith('/rooms.json') ? geometry : null,
  } });
  const [layout, scene] = await Promise.all([service.getLayoutSnapshot(state), service.getSnapshot(state)]);
  assert.equal(scene.mode, 'placed');
  assert.deepEqual(scene.missingRooms, []);
  assert.deepEqual(scene.rooms.map(r => r.room), layout.rooms.map(r => r.room));
  assert.equal(layout.rooms.length, 8);
  assert.equal(layout.rooms[1].room, 'GoAxSpawnCorruptedRuins');
  assert.equal(layout.rooms[7].room, 'GoAxDeadendCorruptedDen');
  const fit = fitDungeonFrames(frames, layout);
  assert.deepEqual(fit.matrix.slice(12, 15).map(Math.round), [100, 996, -50]);
  assert.equal(fitDungeonFrames(frames.slice(1), layout), null);

  watcher.stop();
  const noBuild = enter();
  assert.equal(noBuild.buildLabel, undefined);
  const original = await service.getLayoutSnapshot(noBuild);
  assert.equal(original.rooms[1].room, 'GoAxSpawnGlade');
  assert.equal(original.rooms[7].room, 'GoAxDeadendSpring');
  assert.equal(fitDungeonFrames(frames, original), null);
  assert.equal(layoutForBuild(legacy, [], '2026.12.04.15.15'), legacy);
  const current = { ...legacy, components: components.toSpliced(16, 1) };
  assert.equal(layoutForBuild(current, [], build), current);
});

test('both Neathuns Cocoons tables use the two extracted exits and retain their own entrance', () => {
  const exits = [{ room: 'NEAxExitMushroomAscend' }, { room: 'NEAxExitRoots' }];
  const source = { set: 'Neathuns', components: [null, null, null, ...exits] };
  for (const variant of ['', 'Council']) {
    const table = { set: 'Neathuns', level_path: `/SF/Levels/Procs/Tales/NeathunsTalesCocoons${variant}ProcLevel`,
      spawns: [{ room: variant ? 'NEAxStreamingEntranceA' : 'NEAxStreamingCurveTunnel' }],
      components: Array.from({ length: 29 }, (_, i) => ({ room: i === 3 ? 'NEAxExitBoss' : 'room' + i })) };
    const updated = layoutForBuild(table, [source, table], build);
    assert.equal(updated.spawns, table.spawns);
    assert.deepEqual(updated.components.slice(3, 5), exits);
    assert.deepEqual(updated.components.slice(5), table.components.slice(4));
    assert.equal(layoutForBuild(updated, [source], build), updated);
    assert.equal(layoutForBuild(table, [], build), null);
  }
});

test('only the old Undercity greenhouse west portal changes height, without mutating the feed', () => {
  const room = component('UnderCityConGreenhouse', [43.75,2.5,-26,1,0], [8,6.5,-80.5,0,-1],
    [-4,4.5,23.25,0,1], [-52.25,-3.00001,-6.999998,-1,0]);
  const table = { set: 'UnderCityMidrath', components: [{ ...room, kind: 'objective' }, { ...room, kind: 'interior' }] };
  const current = layoutForBuild(table, [], build);
  const doors = current.components[0].portals;
  assert.deepEqual(doors.slice(0, 3), room.portals.slice(0, 3));
  assert.ok(Math.abs(doors[3].position[1] + 2.75001) < .00001);
  assert.deepEqual(current.components[1].portals, doors);
  assert.equal(room.portals[3].position[1], -3.00001);
  assert.equal(layoutForBuild(current, [], build), current);
});
