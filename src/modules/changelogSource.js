'use strict';

const { mergeChangelog } = require('./releaseNotes');

// The release endpoint serves the full history. Retain at most a single
// response's worth of notes across incomplete or stale CDN snapshots.
const MAX_CHANGELOG_BYTES = 512 * 1024;

function retainedHistory(catalog) {
  const versions = [];
  let remaining = MAX_CHANGELOG_BYTES - Buffer.byteLength('{"versions":[]}');
  for (const { version, changes } of catalog.versions) {
    const entry = { version, changes };
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + (versions.length ? 1 : 0);
    if (bytes > remaining) continue;
    remaining -= bytes;
    versions.push(entry);
  }
  return { versions };
}

function createChangelogSource({ readBundled, readRemote, log = () => {} }) {
  let bundled = null, previousRemote = null, pending = null;

  async function read(source, label) {
    try { return await source?.(); }
    catch (error) { log(`Could not read ${label} changelog: ${error.message}`); return null; }
  }

  async function refresh() {
    const [local, remote] = await Promise.all([
      bundled || read(readBundled, 'bundled'), read(readRemote, 'remote'),
    ]);
    if (!bundled) {
      const normalized = mergeChangelog(local);
      if (normalized.versions.length) bundled = normalized;
    }
    // A fresh edit takes precedence for its version. Other known releases
    // survive a stale reply, a malformed entry or a connection failure.
    if (Array.isArray(remote?.versions)) previousRemote = retainedHistory(mergeChangelog(remote, previousRemote));
    return mergeChangelog(bundled, previousRemote);
  }

  function load() {
    if (!pending) pending = refresh().finally(() => { pending = null; });
    return pending;
  }
  return { load };
}

module.exports = { createChangelogSource, MAX_CHANGELOG_BYTES };
