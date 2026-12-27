import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { SmartAlbumScheduler } from '../../src/albums/scheduler.mjs';
import { runSmartAlbumJob } from '../../src/albums/smartAlbums.mjs';
import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { createAlbumsRoutes } from '../../src/routes/albums.mjs';

const ids = (count, prefix = 'photo') => Array.from({ length: count }, (_, i) => prefix + i);
const page = (values) => ({ assets: { items: [...values].map(id => ({ id, type: 'IMAGE' })), nextPage: null } });
const config = { searchPageSize: 1000, maxSearchPages: 25 };
const previous = '2025-01-01T00:00:00.000Z';

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-album-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const openStore = () => new SmartAlbumStore(join(dir, 'albums.json'), { installationSecret: Buffer.alloc(32, 7) });
  const store = openStore();
  await store.addJob({
    id: 'rule', albumId: 'album', albumName: 'On the trail', query: 'mountains', filters: {},
    smart: true, enabled: true, intervalDays: 7, includeAllResults: true,
    lastSuccessAt: previous, lastRunAt: previous, nextRunAt: previous,
    lastResult: { rankedCount: 120, addedCount: 2, removedCount: 1 },
    ...options,
  });
  const members = new Set(ids(120));
  const writes = [];
  const immich = {
    matches: [],
    async getServerVersion() { return { major: 4, minor: 0, patch: 1 }; },
    async listTags() { return [{ id: 'hidden', value: 'frame/never-show' }]; },
    async searchSmart() { return page(this.matches); },
    async searchMetadata(body) {
      if (body.tagIds) return page(this.excluded || []);
      return page(body.albumIds ? members : this.matches);
    },
    async addAssetsToAlbum(album, values) {
      writes.push('add');
      for (const id of values) members.add(id);
    },
    async removeAssetsFromAlbum(album, values) {
      writes.push('remove');
      for (const id of values) members.delete(id);
    },
  };
  const enrichRepo = {
    searchCaptions() { return immich.matches.map(assetId => ({ assetId })); },
    loadAssetTagsFor() { return {}; },
    latestSuccessFor(values) { return values.map(asset_id => ({ asset_id })); },
  };
  const log = t.mock.method(console, 'warn', () => {});
  const run = (updateAnyway) => runSmartAlbumJob({ immich, store, enrichRepo, config, jobId: 'rule', updateAnyway });
  return { immich, members, writes, run, store, openStore, log, enrichRepo };
}

for (const bestOf of [false, true]) {
  const kind = bestOf ? 'Best of' : 'ranked';
  test(kind + ' holds a large drop before any additions or removals and permits one reviewed update', async t => {
    const { immich, members, writes, run, log } = await fixture(t, { bestOf });
    immich.matches = [...ids(39), 'new'];
    const held = await run();
    assert.deepEqual(writes, []);
    assert.equal(held.lastHold.currentCount, 120);
    assert.equal(held.lastHold.proposedCount, 40);
    assert.equal(held.lastHold.removalCount, 81);
    assert.match(held.lastHold.message, /81.*120.*40/);
    assert.ok(log.mock.calls.some(call => call.arguments[0].includes(held.lastHold.message)));
    assert.ok(held.lastHold.confirmation);
    immich.matches.reverse();
    const updated = await run(held.lastHold.confirmation);
    assert.equal(updated.lastResult.addedCount, 1);
    assert.equal(updated.lastResult.removedCount, 81);
    assert.equal(updated.lastHold, null);
    assert.deepEqual(members, new Set(immich.matches));
    members.clear();
    for (const id of ids(120)) members.add(id);
    writes.length = 0;
    await assert.rejects(run(held.lastHold.confirmation), { code: 'stale_album_update' });
    assert.deepEqual(writes, []);
  });

  test(kind + ' schedule keeps the album on an empty result, saves the reason and keeps the normal interval', async t => {
    const { immich, members, store, writes, openStore, log, enrichRepo } = await fixture(t, { bestOf });
    const scheduler = new SmartAlbumScheduler({ immich, config, store, enrichRepo });
    await scheduler.tick();
    const held = await openStore().getJob('rule');
    assert.deepEqual(writes, []);
    assert.equal(members.size, 120);
    assert.equal(held.lastSuccessAt, previous);
    assert.equal(held.lastResult.rankedCount, 120);
    assert.equal(held.lastHold.proposedCount, 0);
    assert.equal(held.lastHold.confirmation, null);
    assert.match(held.lastHold.message, /empty/);
    assert.equal(Date.parse(held.nextRunAt) - Date.parse(held.lastRunAt), 7 * 86_400_000);
    assert.equal(held.enabled, true);
    assert.equal(held.scheduleQuarantined, false);
    await scheduler.tick();
    assert.equal(log.mock.callCount(), 1);
    immich.matches = ids(100);
    await scheduler.tick(new Date(held.nextRunAt));
    assert.equal(members.size, 100);
    assert.equal((await store.getJob('rule')).lastHold, null);
  });
}

test('a changed selection needs a new confirmation, and an empty answer cannot be forced', async t => {
  const { immich, members, run, writes } = await fixture(t);
  immich.matches = ids(40);
  const first = await run();
  immich.matches[0] = 'photo99';
  const sameCounts = await run(first.lastHold.confirmation);
  assert.equal(sameCounts.lastHold.removalCount, first.lastHold.removalCount);
  assert.equal(sameCounts.lastHold.proposedCount, first.lastHold.proposedCount);
  assert.notEqual(sameCounts.lastHold.confirmation, first.lastHold.confirmation);
  immich.matches[0] = 'different';
  const second = await run(sameCounts.lastHold.confirmation);
  assert.ok(second.lastHold.confirmation);
  assert.notEqual(second.lastHold.confirmation, first.lastHold.confirmation);
  members.delete('photo98');
  members.add('added-by-hand');
  const third = await run(second.lastHold.confirmation);
  assert.notEqual(third.lastHold.confirmation, second.lastHold.confirmation);
  immich.matches = [];
  const empty = await run(third.lastHold.confirmation);
  assert.equal(empty.lastHold.confirmation, null);
  assert.deepEqual(writes, []);
});

test('a scheduled large drop never inherits a manual override, including after restart', async t => {
  const { immich, run, openStore, writes } = await fixture(t);
  immich.matches = ids(40);
  const held = await run();
  const store = openStore();
  assert.deepEqual((await store.getJob('rule')).lastHold, held.lastHold);
  const scheduler = new SmartAlbumScheduler({ immich, config, store });
  await scheduler.tick(new Date(held.nextRunAt));
  assert.deepEqual(writes, []);
  assert.equal((await store.getJob('rule')).lastHold.proposedCount, 40);
});

test('a failed search keeps the last warning until an update succeeds', async t => {
  const { immich, run, store, writes } = await fixture(t);
  immich.matches = ids(40);
  const held = await run();
  const search = immich.searchSmart;
  immich.searchSmart = async () => { throw new Error('Search unavailable'); };
  await assert.rejects(run(), /Search unavailable/);
  const failed = await store.getJob('rule');
  assert.deepEqual(failed.lastHold, held.lastHold);
  assert.match(failed.lastError, /Search unavailable/);
  assert.deepEqual(writes, []);
  immich.searchSmart = search;
  assert.equal((await run(failed.lastHold.confirmation)).lastHold, null);
});

for (const approve of [true, false]) {
  test('a partial write clears the old hold on ' + (approve ? 'approval' : 'normal Run'), async t => {
    const { immich, run, members, openStore } = await fixture(t);
    immich.matches = [...ids(39), 'new'];
    const held = await run();
    if (!approve) immich.matches = ids(60);
    const remove = immich.removeAssetsFromAlbum;
    let batches = 0;
    immich.removeAssetsFromAlbum = async (album, values) => {
      if (++batches === 2) throw new Error('Removal interrupted');
      await remove(album, values);
    };
    await assert.rejects(run(approve ? held.lastHold.confirmation : undefined), /Removal interrupted/);
    assert.equal(members.size, approve ? 71 : 70);
    const failed = await openStore().getJob('rule');
    assert.match(failed.lastError, /Removal interrupted/);
    assert.equal(failed.lastHold, null);
    await assert.rejects(run(held.lastHold.confirmation), { code: 'stale_album_update' });
  });
}

test('an already empty album can stay empty without a warning', async t => {
  const { members, run, log } = await fixture(t);
  members.clear();
  const result = await run();
  assert.equal(result.lastResult.rankedCount, 0);
  assert.equal(result.lastHold, null);
  assert.equal(log.mock.callCount(), 0);
});

for (const count of [59, 60, 100, 120]) {
  test('120 to ' + count + ' compares final sizes, even with replacement photos', async t => {
    const { immich, members, run, writes } = await fixture(t, { maxResults: 120, includeAllResults: false });
    immich.matches = ids(count, 'replacement');
    // Uploaded since the last update: older replacements get their own check.
    immich.searchSmart = async () => ({ assets: {
      items: immich.matches.map(id => ({ id, type: 'IMAGE', createdAt: '2025-01-05T00:00:00.000Z' })), nextPage: null,
    } });
    const result = await run();
    if (count < 60) {
      assert.deepEqual(writes, []);
      assert.equal(result.lastHold.proposedCount, count);
    } else {
      assert.deepEqual(members, new Set(immich.matches));
      assert.equal(result.lastResult.removedCount, 120);
    }
  });
}

test('filter-only updates still remove every member when nothing matches', async t => {
  const { members, run } = await fixture(t, { query: '', filters: { city: 'Example' } });
  const result = await run();
  assert.equal(members.size, 0);
  assert.equal(result.lastResult.removedCount, 120);
});

test('blanket exclusions count towards the drop and a held run leaves every member in place', async t => {
  const { immich, run, writes } = await fixture(t);
  immich.matches = ids(120);
  immich.excluded = ids(80);
  const held = await run();
  assert.equal(held.lastHold.proposedCount, 40);
  assert.deepEqual(writes, []);
});

test('a confirmation does not apply a different update even if search has recovered', async t => {
  const { immich, run, writes } = await fixture(t);
  immich.matches = ids(40);
  const held = await run();
  immich.matches = ids(100);
  const changed = await run(held.lastHold.confirmation);
  assert.equal(changed.lastHold.message, 'The result changed. This update would now add 0 photos and remove 20. Choose Run to update the album.');
  assert.equal(changed.lastHold.confirmation, null);
  assert.deepEqual(writes, []);
  assert.equal((await run()).lastResult.removedCount, 20);
});

test('a hold that cannot be saved records the error and waits for the normal next run', async t => {
  const { immich, store, openStore, writes, run } = await fixture(t);
  immich.matches = ids(40);
  const save = store.updateJob.bind(store);
  let saves = 0;
  // For example a rules file with no room left for the notice.
  t.mock.method(store, 'updateJob', (...args) => {
    saves += 1;
    return saves === 1 ? Promise.reject(new Error('Smart Album state exceeds the limit.')) : save(...args);
  });

  await assert.rejects(run(), /exceeds the limit/);
  const job = await openStore().getJob('rule');
  assert.equal(job.lastError, 'Smart Album state exceeds the limit.');
  assert.ok(new Date(job.nextRunAt) > new Date(Date.now() + 6 * 86_400_000));
  assert.deepEqual(writes, []);
});

test('the run route protects a bodyless POST and accepts the current confirmation once', async t => {
  const { immich, store, writes, members } = await fixture(t);
  const route = createAlbumsRoutes({ immich, store, config: { albums: config }, requireImmich: () => true });
  async function post(updateAnyway) {
    const data = updateAnyway === undefined ? '' : JSON.stringify({ updateAnyway });
    const request = Readable.from([data]);
    request.method = 'POST';
    request.headers = data ? { 'content-type': 'application/json', 'content-length': String(data.length) } : {};
    const response = {
      writeHead(status) { this.status = status; },
      end(body) { this.body = JSON.parse(body); },
    };
    await route(request, response, { pathname: '/api/albums/jobs/rule/run' });
    return response;
  }
  immich.matches = ids(40);
  const held = await post();
  assert.equal(held.status, 200);
  const { confirmation } = held.body.job.lastHold;
  assert.equal((await post(true)).status, 409);
  assert.deepEqual(writes, []);
  assert.equal((await post(confirmation)).body.job.lastHold, null);
  assert.equal(members.size, 40);
  assert.equal((await post(confirmation)).body.error.code, 'stale_album_update');
});

test('the run route treats an empty chunked POST as a normal run and refuses other content', async t => {
  const { immich, store, writes } = await fixture(t);
  const route = createAlbumsRoutes({ immich, store, config: { albums: config }, requireImmich: () => true });
  const server = http.createServer((request, response) => {
    route(request, response, new URL(request.url, 'http://localhost')).catch(error => {
      response.writeHead(error.status ?? 500).end(JSON.stringify({ code: error.code }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const post = (body = '') => new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: server.address().port, method: 'POST', agent: false,
      path: '/api/albums/jobs/rule/run', headers: { 'transfer-encoding': 'chunked' },
    }, async response => {
      let text = '';
      for await (const chunk of response) text += chunk;
      resolve({ status: response.statusCode, body: JSON.parse(text) });
    });
    request.on('error', reject);
    request.end(body);
  });

  immich.matches = ids(40);
  const held = await post();
  assert.equal(held.status, 200);
  assert.ok(held.body.job.lastHold.confirmation);
  assert.deepEqual(await post('updateAnyway=yes'), { status: 415, body: { code: 'unsupported_media_type' } });
  assert.deepEqual(writes, []);
});
