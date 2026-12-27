import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { createSmartAlbumJob, describeJobUpdates, runSmartAlbumJob } from '../../src/albums/smartAlbums.mjs';
import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { createAlbumsRoutes } from '../../src/routes/albums.mjs';

// What an update does when Immich refuses new photos (PIC-553), and when a text
// search would swap most of an album (PIC-552). Every album here is made up.

const DAY = 86_400_000;
const config = { searchPageSize: 1000, maxSearchPages: 25 };
const ids = (count, prefix = 'old') => Array.from({ length: count }, (_, index) => `${prefix}${index}`);
const lastUpdate = '2026-12-19T15:30:00.000Z';
const before = '2026-11-01T00:00:00.000Z';
const after = '2026-12-20T00:00:00.000Z';

async function fixture(t, { members = ids(50), ...rule } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-album-safety-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'albums.json');
  const store = new SmartAlbumStore(file, { installationSecret: Buffer.alloc(32, 7) });
  await store.addJob({
    id: 'rule', albumId: 'album', albumName: 'Lighthouses', query: 'lighthouse', filters: {},
    smart: true, enabled: true, intervalDays: 7, includeAllResults: false, maxResults: 50,
    createdAt: before, lastRunAt: lastUpdate, lastSuccessAt: lastUpdate, nextRunAt: lastUpdate,
    lastResult: { rankedCount: 50, addedCount: 2, removedCount: 2 },
    ...rule,
  });
  const album = new Set(members);
  const removals = [];
  const immich = {
    matches: members,
    excluded: [],
    uploaded: () => before,
    refuse: () => null,
    page: (values) => ({ assets: {
      items: values.map((id) => ({ id, type: 'IMAGE', createdAt: immich.uploaded(id) })), nextPage: null,
    } }),
    async getServerVersion() { return { major: 4, minor: 0, patch: 1 }; },
    async listTags() { return [{ id: 'hidden', value: 'frame/never-show' }]; },
    async searchSmart() { return this.page(this.matches); },
    async searchMetadata(body) {
      return this.page(body.tagIds ? this.excluded : body.albumIds ? [...album] : this.matches);
    },
    async createAlbum() { return { id: 'album' }; },
    async addAssetsToAlbum(albumId, assetIds) {
      return assetIds.map((id) => {
        const error = album.has(id) ? 'duplicate' : this.refuse(id);
        if (error) return { id, success: false, error };
        album.add(id);
        return { id, success: true };
      });
    },
    async removeAssetsFromAlbum(albumId, assetIds) {
      removals.push(...assetIds);
      return assetIds.map((id) => ({ id, success: album.delete(id) }));
    },
  };
  const enrichRepo = {
    searchCaptions() { return immich.matches.map((assetId) => ({ assetId })); },
    loadAssetTagsFor() { return {}; },
    latestSuccessFor(values) { return values.map((asset_id) => ({ asset_id })); },
  };
  t.mock.method(console, 'warn', () => {});
  const run = (updateAnyway) => runSmartAlbumJob({ immich, store, enrichRepo, config, jobId: 'rule', updateAnyway });
  return { immich, album, removals, enrichRepo, store, file, run };
}

const refuse = (...values) => (id) => (values.includes(id) ? 'no_permission' : null);

test('one refused photo of five keeps one old photo, and a Top 50 stays at 50', async (t) => {
  const { immich, album, removals, run } = await fixture(t);
  // Five photos fall out of the Top 50. The album lists its newest photo first.
  immich.matches = [...ids(5, 'new'), ...ids(50).slice(5)];
  immich.uploaded = () => after;
  immich.refuse = refuse('new2');
  const job = await run();
  assert.equal(album.size, 50);
  assert.equal(album.has('old0'), true, 'the newest of the photos that would have gone stays');
  assert.deepEqual(removals, ['old1', 'old2', 'old3', 'old4']);
  const { addedCount, removedCount, refusedCount, keptCount } = job.lastResult;
  assert.deepEqual({ addedCount, removedCount, refusedCount, keptCount }, { addedCount: 4, removedCount: 4, refusedCount: 1, keptCount: 1 });
  assert.equal(job.lastError, null);
  assert.ok(job.lastSuccessAt > lastUpdate);
  assert.equal(describeJobUpdates(job).notUpdating, false);
});

test('when Immich refuses every new photo nothing is removed and the album counts as not updating', async (t) => {
  for (const [count, message] of [
    [5, 'Immich refused all 5 new photos, so the album keeps its old ones.'],
    [1, 'Immich refused the new photo, so the album keeps its old ones.'],
  ]) {
    const { immich, album, removals, store, run } = await fixture(t);
    immich.matches = [...ids(count, 'new'), ...ids(50).slice(count)];
    immich.excluded = ['old0'];
    immich.uploaded = () => after;
    immich.refuse = () => 'no_permission';
    await assert.rejects(run(), { message, code: 'photos_refused' });
    assert.deepEqual([...album], ids(50));
    assert.deepEqual(removals, []);
    const job = await store.getJob('rule');
    assert.equal(job.lastError, message);
    assert.equal(job.lastSuccessAt, lastUpdate);
    assert.equal(job.lastResult.rankedCount, 50, 'the counts of the last successful update stay');
    assert.equal(Date.parse(job.nextRunAt) - Date.parse(job.lastRunAt), 7 * DAY, 'a refusal gets no short tries');
    assert.deepEqual(describeJobUpdates(job), { notUpdating: true, waitingForImmich: false, refusedByLimit: false });

    immich.refuse = () => null;
    assert.equal((await run()).lastError, null);
    assert.equal(album.has('new0'), true);
  }
});

test('an album without a size limit follows the same rule', async (t) => {
  const everything = { query: '', filters: { people: [{ id: 'ada', name: 'Ada' }] }, includeAllResults: true };
  const partly = await fixture(t, { members: ids(200), ...everything });
  // Three photos no longer show Ada. Of two new ones, Immich refuses one.
  partly.immich.matches = [...ids(2, 'new'), ...ids(200).slice(3)];
  partly.immich.refuse = refuse('new1');
  const job = await partly.run();
  assert.deepEqual(partly.removals, ['old1', 'old2']);
  assert.equal(partly.album.has('old0'), true);
  assert.equal(job.lastResult.keptCount, 1);
  // The next update in which nothing is refused removes it.
  partly.immich.matches = ['new0', ...ids(200).slice(3)];
  await partly.run();
  assert.equal(partly.album.has('old0'), false);

  // Before PIC-553 this album ended up empty.
  const all = await fixture(t, { members: ids(3), ...everything });
  all.immich.matches = ['new0'];
  all.immich.refuse = () => 'no_permission';
  await assert.rejects(all.run(), { code: 'photos_refused' });
  assert.equal(all.album.size, 3);
});

test('a blanket-excluded photo still leaves in a partly refused update', async (t) => {
  const { immich, album, run } = await fixture(t);
  immich.matches = [...ids(3, 'new'), ...ids(50).slice(3)];
  immich.excluded = ['old0'];
  immich.uploaded = () => after;
  immich.refuse = refuse('new0', 'new1');
  const job = await run();
  assert.equal(album.has('old0'), false);
  assert.deepEqual([album.has('old1'), album.has('old2')], [true, true]);
  assert.equal(job.lastResult.keptCount, 2);
});

test('a photo marked never-show in Pictaria does not stay, even before Immich knows', async (t) => {
  for (const bestOf of [true, false]) {
    const { immich, album, enrichRepo, run } = await fixture(t, { bestOf });
    immich.matches = [...ids(2, 'new'), ...ids(50).slice(2)];
    immich.uploaded = () => after;
    immich.refuse = refuse('new1');
    enrichRepo.loadAssetTagsFor = (values, { prefix }) => (
      prefix === 'frame/' && values.includes('old0') ? { old0: ['frame/never-show'] } : {});
    const job = await run();
    assert.equal(album.has('old0'), false);
    assert.equal(album.has('old1'), true);
    assert.equal(job.lastResult.keptCount, 1);
  }
});

test('the newest old photo stays on Immich before 3.1, whatever its visibility', async (t) => {
  const { immich, album, run } = await fixture(t, { members: ['timeline2021', 'archived2026'], query: '', filters: { city: 'Port Alder', excludeTags: [] }, includeAllResults: true });
  const taken = (id) => `${/\d{4}$/.exec(id)?.[0] ?? 2025}-06-01T12:00:00.000Z`;
  const select = ({ albumIds, visibility, takenAfter = '', takenBefore = '9' }) => (albumIds ? [...album] : ['new0', 'new1'])
    .filter((id) => (id.startsWith('archived') ? 'archive' : 'timeline') === visibility && taken(id) >= takenAfter && taken(id) <= takenBefore);
  immich.getServerVersion = async () => ({ major: 2, minor: 7, patch: 5 });
  immich.searchMetadata = async (body) => ({ assets: { items: select(body).map((id) => ({ id, type: 'IMAGE', fileCreatedAt: taken(id) })), nextPage: null } });
  immich.searchStatistics = async (body) => ({ total: select(body).length });
  immich.refuse = refuse('new1');
  await run();
  assert.deepEqual([...album].sort(), ['archived2026', 'new0']);
});

test('the order of the old photos is Immich\'s own, to its last digit', async (t) => {
  const rule = { query: '', filters: { city: 'Port Alder', excludeTags: [] }, includeAllResults: true };
  // Immich 3.1 or later lists an album newest first, also a photo whose date can't be read.
  const modern = await fixture(t, { members: ['taken1950', 'undated'], ...rule });
  modern.immich.matches = ['new0', 'new1'];
  modern.immich.refuse = refuse('new1');
  const { searchMetadata } = modern.immich;
  modern.immich.searchMetadata = async function answerWithDates(body) {
    const answer = await searchMetadata.call(this, body);
    for (const item of answer.assets.items) item.fileCreatedAt = item.id === 'taken1950' ? '1950-06-01T12:00:00.000Z' : null;
    return answer;
  };
  await modern.run();
  assert.deepEqual([...modern.album].sort(), ['new0', 'taken1950']);

  // Before 3.1 the groups are put together here. These two are 10 microseconds apart.
  const { immich, album, run } = await fixture(t, { members: ['timelineEarlier', 'archivedLater'], ...rule });
  const taken = { timelineEarlier: '2025-06-01T12:00:00.100005Z', archivedLater: '2025-06-01T12:00:00.100015Z' };
  const select = ({ albumIds, visibility }) => (albumIds ? [...album] : ['new0', 'new1'])
    .filter((id) => (id.startsWith('archived') ? 'archive' : 'timeline') === visibility);
  immich.getServerVersion = async () => ({ major: 2, minor: 7, patch: 5 });
  immich.searchMetadata = async (body) => ({ assets: {
    items: select(body).map((id) => ({ id, type: 'IMAGE', fileCreatedAt: taken[id] ?? '2026-06-01T12:00:00.000Z' })), nextPage: null,
  } });
  immich.searchStatistics = async (body) => ({ total: select(body).length });
  immich.refuse = refuse('new1');
  await run();
  assert.deepEqual([...album].sort(), ['archivedLater', 'new0']);
});

test('refusals are counted across batches, and no more photos stay than would have gone', async (t) => {
  const { immich, album, run } = await fixture(t, { members: ids(4), includeAllResults: true });
  immich.matches = [...ids(120, 'new'), 'old3'];
  immich.uploaded = () => after;
  immich.refuse = (id) => (Number(id.slice(3)) >= 45 && Number(id.slice(3)) < 60 ? 'no_permission' : null);
  const job = await run();
  assert.equal(job.lastResult.addedCount, 105);
  assert.equal(job.lastResult.refusedCount, 15);
  assert.equal(job.lastResult.keptCount, 3);
  assert.equal(album.size, 109);
});

test('a photo that is already in the album is not a refusal, and an answer without a photo is', async (t) => {
  const { immich, removals, store, file, run } = await fixture(t);
  immich.uploaded = () => after;
  immich.matches = [...ids(2, 'new'), ...ids(50).slice(2)];
  // Someone else added both photos between the read and the write.
  immich.addAssetsToAlbum = async (albumId, assetIds) => assetIds.map((id) => ({ id, success: false, error: 'duplicate' }));
  const job = await run();
  assert.deepEqual(removals.splice(0), ['old0', 'old1']);
  assert.equal(job.lastResult.addedCount, 0);
  assert.equal(job.lastError, null);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /refusedCount|keptCount/, 'stored only when Immich refused a photo');

  immich.matches = [...ids(2, 'more'), ...ids(50).slice(4)];
  immich.addAssetsToAlbum = async () => [];
  await assert.rejects(run(), { code: 'photos_refused' });
  assert.deepEqual(removals, []);
  assert.match((await store.getJob('rule')).lastError, /refused all \d+ new photos/);
});

test('the first fill of a new album says what Immich refused, and the routes pass the reason on', async (t) => {
  const { immich, album, store } = await fixture(t, { members: [] });
  const input = { query: 'boats', albumName: 'Old harbour', filters: {}, smart: true, intervalDays: 7, includeAllResults: false, maxResults: 50 };
  immich.matches = ids(50, 'boat');
  immich.refuse = refuse('boat3');
  const partly = await createSmartAlbumJob({ immich, store, config, input });
  assert.deepEqual([partly.lastResult.addedCount, partly.lastResult.refusedCount, partly.lastResult.keptCount], [49, 1, 0]);

  const route = createAlbumsRoutes({ immich, store, config: { albums: config }, requireImmich: () => true });
  const post = async (pathname, body) => {
    const data = body ? JSON.stringify(body) : '';
    const request = Readable.from([data]);
    Object.assign(request, { method: 'POST', headers: data ? { 'content-type': 'application/json', 'content-length': String(data.length) } : {} });
    const response = { writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await route(request, response, { pathname });
    return response;
  };
  immich.matches = ids(50, 'ferry');
  immich.refuse = () => 'no_permission';
  const created = await post('/api/albums/jobs', input);
  assert.equal(created.status, 502);
  assert.deepEqual(created.body.error, { code: 'photos_refused', message: 'Immich refused all 50 photos.' });
  const job = (await store.listJobs()).at(-1);
  assert.equal(job.lastError, 'Immich refused all 50 photos.');
  assert.equal(job.lastSuccessAt, null);
  assert.equal(Date.parse(job.nextRunAt) - Date.parse(job.lastRunAt), 7 * DAY);

  album.clear();
  const rerun = await post(`/api/albums/jobs/${job.id}/run`);
  assert.equal(rerun.status, 502);
  assert.equal(rerun.body.error.code, 'photos_refused');
});

const TOP_120 = { members: ids(120), maxResults: 120 };
const swap = (count, prefix = 'other') => [...ids(count, prefix), ...ids(120).slice(count)];

test('a text search that would swap most of an album waits for one approval', async (t) => {
  const { immich, album, removals, store, run } = await fixture(t, TOP_120);
  immich.matches = swap(119);
  const held = await run();
  assert.equal(held.lastHold.message, 'This update would replace 119 of 120 photos with others that were already in Immich. '
    + 'Immich may still be rebuilding Smart Search. If so, choose Run when it has finished.');
  assert.deepEqual([...album], ids(120));
  assert.equal(describeJobUpdates(held).notUpdating, true);
  assert.equal(held.lastError, null);
  assert.equal(Date.parse(held.nextRunAt) - Date.parse(held.lastRunAt), 7 * DAY);

  // The next scheduled run is checked afresh, never approved by the old one.
  await runSmartAlbumJob({ immich, store, config, jobId: 'rule', scheduled: true });
  const again = await store.getJob('rule');
  assert.ok(again.lastHold.confirmation);
  const approved = await run(again.lastHold.confirmation);
  assert.equal(approved.lastHold, null);
  assert.equal(removals.length, 119);
  assert.deepEqual(new Set(album), new Set(immich.matches));

  // A rebuild that finishes later brings the right photos back: held once too.
  immich.matches = ids(120);
  assert.match((await run()).lastHold.message, /^This update would replace 119 of 120 photos/);
});

test('the swap check starts above half of the album and counts only photos Immich already had', async (t) => {
  const cases = [
    { name: 'exactly half', matches: swap(60), held: false },
    { name: 'one more than half', matches: swap(61), held: true },
    { name: 'photos uploaded since the last update', matches: swap(119), uploaded: () => after, held: false },
    { name: 'half of them new', matches: swap(119), uploaded: (id) => (Number(id.slice(5)) % 2 ? after : before), held: false },
    { name: 'no upload date', matches: swap(119), uploaded: () => undefined, held: true },
    { name: 'an album of 8 photos', members: ids(8), matches: ids(8, 'other'), held: false },
    { name: 'an album of 10 photos', members: ids(10), matches: ids(10, 'other'), held: true },
    { name: 'a lower limit', members: ids(100), matches: ids(50), held: false },
    { name: 'a higher limit', members: ids(50), matches: ids(100), held: false },
    { name: 'filters only', query: '', filters: { city: 'Port Alder' }, matches: swap(119), held: false },
    { name: 'Best of', bestOf: true, matches: swap(119), held: false },
    // Never updated: compared with the day the rule was created.
    { name: 'a first fill that broke off', lastSuccessAt: null, matches: swap(119), uploaded: () => after, held: false },
  ];
  for (const { name, matches, uploaded, held, ...rule } of cases) {
    await t.test(name, async (t) => {
      const { immich, album, run } = await fixture(t, { ...TOP_120, ...rule });
      const members = [...album];
      immich.matches = matches;
      if (uploaded) immich.uploaded = uploaded;
      const job = await run();
      assert.equal(Boolean(job.lastHold), held);
      assert.deepEqual(new Set(album), new Set(held ? members : matches));
    });
  }
});

test('the size check speaks first, and a changed result names what the update would do now', async (t) => {
  const { immich, album, run } = await fixture(t, TOP_120);
  immich.matches = ids(40, 'other');
  assert.match((await run()).lastHold.message, /^This update would remove 120 of 120 photos and leave 40\./);

  immich.matches = swap(119);
  const swapped = await run();
  immich.matches = swap(3);
  const changed = await run(swapped.lastHold.confirmation);
  assert.equal(changed.lastHold.message, 'The result changed. This update would now add 3 photos and remove 3. Choose Run to update the album.');
  assert.equal(changed.lastHold.confirmation, null);
  assert.deepEqual([...album], ids(120));
  immich.matches = swap(1);
  await run();
  assert.equal(album.has('other0'), true);
});
