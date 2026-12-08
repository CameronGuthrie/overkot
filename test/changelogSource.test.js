'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChangelogSource, MAX_CHANGELOG_BYTES } = require('../src/modules/changelogSource');

const release = (version, ...changes) => ({ version, changes });
const history = (...versions) => ({ versions });

test('overlapping Info and update reads share one request and the next read fetches the latest notes', async () => {
  let bundleReads = 0, remoteReads = 0, finish;
  const source = createChangelogSource({
    readBundled: () => { bundleReads++; return history(release('1.0.0', 'Installed')); },
    readRemote: () => { remoteReads++; return new Promise(resolve => { finish = resolve; }); },
  });
  const first = source.load();
  assert.equal(source.load(), first);
  finish(history(release('1.0.0', 'Old remote wording')));
  assert.deepEqual(await first, history(release('1.0.0', 'Installed')));
  const next = source.load();
  finish(history(release('1.1.0', 'New release')));
  assert.deepEqual(await next, history(release('1.1.0', 'New release'), release('1.0.0', 'Installed')));
  assert.equal(bundleReads, 1); assert.equal(remoteReads, 2);
});

test('offline reads retry and stale or malformed records cannot erase known updates', async () => {
  const installed = release('1.0.0', 'Installed'), offered = release('1.1.0', 'Offered');
  let local = null, remote = null;
  const source = createChangelogSource({
    readBundled: () => { if (!local) throw new Error('read failed'); return local; },
    readRemote: () => { if (!remote) throw new Error('offline'); return remote; },
  });
  assert.deepEqual(await source.load(), history());
  local = history(installed); remote = history(offered);
  const snapshot = await source.load();
  assert.deepEqual(snapshot, history(offered, installed));
  snapshot.versions[0].changes.push('caller edit');
  for (remote of [null, { versions: 'bad' }, history(installed), history(release('1.1.0', null, 9, '  '))]) {
    assert.deepEqual(await source.load(), history(offered, installed));
  }
  remote = history(release('1.1.0', 'Corrected notes'));
  assert.deepEqual((await source.load()).versions[0].changes, ['Corrected notes']);
});

test('remote history stays within its byte budget across incomplete snapshots', async () => {
  let version = 0;
  const changes = 'é'.repeat(MAX_CHANGELOG_BYTES / 8);
  const source = createChangelogSource({ readRemote: () => history(release(`1.0.${++version}`, changes)) });
  for (let i = 0; i < 8; i++) {
    const result = await source.load();
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= MAX_CHANGELOG_BYTES);
    assert.equal(result.versions[0].version, `1.0.${version}`);
  }
});
