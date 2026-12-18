'use strict';

// A fingerprint addresses the generator's ordered component table. A stale
// table can pass every bit check when two different rooms have the same door
// count. Apply only known changes to legacy feeds, before any consumer decodes.
const PRELUDES_17_5 = '2026.12.16.10.46';

function greenhouseDoor(room) {
  if (room?.room !== 'UnderCityConGreenhouse') return room;
  const door = room.portals?.[3];
  if (!Array.isArray(door?.position) || door.normal?.[0] !== -1) return room;
  const [x, y, z] = door.position;
  if (x !== -52.25 || !Number.isFinite(y) || !Number.isFinite(z)
    || Math.abs(y + 3) >= .0001 || Math.abs(z + 7) >= .0001) return room;
  // The west door moved up 25 cm. Leave the frame matcher's 3D tolerance intact.
  const height = -2.7500102519989014;
  const updated = { ...door, position: [x, height, z] };
  if (Array.isArray(door.transform)) updated.transform = door.transform.toSpliced(13, 1, height);
  return { ...room, portals: room.portals.toSpliced(3, 1, updated) };
}

function layoutForBuild(table, entries, buildLabel) {
  if (!/^\d{4}(?:\.\d{2}){4}$/.test(buildLabel) || buildLabel < PRELUDES_17_5
    || !Array.isArray(table?.components)) return table;
  const { components, set } = table;
  const path = String(table.level_path).replace(/^\//, '').replace(/\.(level|lp)$/, '');
  if (path === 'SF/Levels/Procs/Tales/GladesTalesCorrupted' && components.length === 27
    && components[16]?.room === 'GoAxSpawnGlade' && components[17]?.room === 'GoAxSpawnCorruptedRuins') {
    return { ...table, components: components.toSpliced(16, 1) };
  }
  if (/^SF\/Levels\/Procs\/Tales\/NeathunsTalesCocoons(?:Council)?ProcLevel$/.test(path)
    && components.length === 29 && components[3]?.room === 'NEAxExitBoss') {
    // Both exits already exist with their own door transforms in this set.
    // Keep the Tale's spawn, caps and serialization, including Council's spawn.
    const source = entries.find(other => other?.set === set && other?.components?.[3]?.room === 'NEAxExitMushroomAscend'
      && other.components?.[4]?.room === 'NEAxExitRoots');
    if (!source) return null;
    return { ...table, components: components.toSpliced(3, 1, source.components[3], source.components[4]) };
  }
  if (set === 'UnderCityMidrath') {
    // Several generators list the greenhouse as both an objective and an interior.
    const updated = components.map(greenhouseDoor);
    if (updated.some((room, i) => room !== components[i])) return { ...table, components: updated };
  }
  return table;
}

module.exports = { layoutForBuild };
