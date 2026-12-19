import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createSmartAlbumJob,
  runSmartAlbumJob,
  searchAllAssets,
  searchBestOfAssets,
} from '../../src/albums/smartAlbums.mjs';
import { parseSmartAlbumSearchPage } from '../../src/albums/searchPage.mjs';

// PIC-493: Immich 2.x, 3.0.x and 4.0 rank smart search by score alone (3.1.0 to
// 3.4.3 add an ID tie-break). Photos with equal scores can change places between
// two page requests, so one photo comes back on a later page and another is
// never returned. Ranked and Best-of reads drop
// the repeat and carry on; metadata search and repeats within one page stay
// refused.

const IMMICH_4 = { major: 4, minor: 0, patch: 0 };
const CONFIG = { searchPageSize: 2, maxSearchPages: 10 };

// Five photos; p2 and p3 tie at the boundary between pages 1 and 2 (size 2).
const BOUNDARY_TIE = [
  { id: 'p1', score: 0.9 },
  { id: 'p2', score: 0.8 },
  { id: 'p3', score: 0.8 },
  { id: 'p4', score: 0.7 },
  { id: 'p5', score: 0.6 },
];

// Four tied photos fill pages 1 and 2 (size 2): when the tie order flips, page
// 2 holds only the photos page 1 already returned, and Immich still says a
// third page follows.
const FOUR_WAY_TIE = [
  { id: 't1', score: 0.8 },
  { id: 't2', score: 0.8 },
  { id: 't3', score: 0.8 },
  { id: 't4', score: 0.8 },
  { id: 'p5', score: 0.7 },
  { id: 'p6', score: 0.6 },
];

// A fake Immich that pages the way Immich does: every search request ranks one
// list, and `page` and `size` select the slice that starts at (page - 1) * size.
// With `reorderTies`, equal scores come back in ascending ID order on one
// request and descending on the next, as smart search without an ID tie-break
// may do (Immich 2.x, 3.0.x and 4.0); without it they keep ID order, as the
// tie-break in Immich 3.1.0 to 3.4.3 does. Metadata
// search reorders the same way when `reorderMetadataTies` is set, and reads an
// album's members (by `albumIds`) in a stable order.
function offsetImmich(photos, { reorderTies = true, reorderMetadataTies = false, members = [] } = {}) {
  const requests = [];
  const counts = { smart: 0, metadata: 0, membership: 0 };
  const album = new Set(members);
  const added = [];
  const removed = [];

  function slice(kind, body, list, reorder) {
    counts[kind] += 1;
    requests.push({ kind, page: body.page, size: body.size });
    const descendingTies = reorder && counts[kind] % 2 === 0;
    const ranked = [...list].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)
      || (descendingTies ? b.id.localeCompare(a.id) : a.id.localeCompare(b.id)));
    const start = (body.page - 1) * body.size;
    return {
      assets: {
        items: ranked.slice(start, start + body.size).map(({ id }) => ({ id, type: 'IMAGE' })),
        nextPage: ranked.length > start + body.size ? String(body.page + 1) : null,
      },
    };
  }

  return {
    requests,
    added,
    removed,
    album,
    async getServerVersion() {
      return IMMICH_4;
    },
    async listTags() {
      return [];
    },
    async searchSmart(body) {
      return slice('smart', body, photos, reorderTies);
    },
    async searchMetadata(body) {
      if (body.albumIds) {
        return slice('membership', body, [...album].map((id) => ({ id })), false);
      }
      return slice('metadata', body, photos, reorderMetadataTies);
    },
    async createAlbum() {
      return { id: 'album-1' };
    },
    async addAssetsToAlbum(albumId, assetIds) {
      added.push(...assetIds);
      for (const id of assetIds) album.add(id);
      return assetIds.map((id) => ({ id, success: true }));
    },
    async removeAssetsFromAlbum(albumId, assetIds) {
      removed.push(...assetIds);
      for (const id of assetIds) album.delete(id);
      return assetIds.map((id) => ({ id, success: true }));
    },
  };
}

// Every photo is enriched and confirmed by its caption, so Best of keeps all.
function confirmingEnrichRepo(photos) {
  const all = photos.map((photo) => photo.id);
  return {
    searchCaptions() {
      return all.map((assetId) => ({ assetId, caption: '', shortCaption: '' }));
    },
    loadAssetTagsFor() {
      return {};
    },
    latestSuccessFor(assetIds) {
      return assetIds.map((assetId) => ({ asset_id: assetId, frame_score: null, aesthetic_score: null }));
    },
  };
}

function memoryStore(jobs = []) {
  return {
    jobs,
    async getJob(id) {
      return this.jobs.find((job) => job.id === id) ?? null;
    },
    async addJob(job) {
      this.jobs.push(job);
      return job;
    },
    async updateJob(id, updater) {
      const index = this.jobs.findIndex((job) => job.id === id);
      this.jobs[index] = { ...this.jobs[index], ...updater(this.jobs[index]) };
      return this.jobs[index];
    },
  };
}

function repeatLogs(context) {
  return context.mock.method(console, 'warn', () => {}).mock;
}

function loggedRepeats(mock) {
  return mock.calls
    .map((call) => String(call.arguments[0]))
    .filter((message) => message.includes('again on a later page'));
}

test('the page check drops earlier-page repeats only when asked and keeps every other check', () => {
  const page = (ids, nextPage) => ({ assets: { items: ids.map((id) => ({ id, type: 'IMAGE' })), nextPage } });
  const parse = (response, current, seen, drop) => parseSmartAlbumSearchPage(response, current, 2, {
    label: 'Test search', seenAssetIds: seen, dropEarlierPageRepeats: drop,
  });

  // Strict by default, as metadata search uses it.
  assert.throws(() => parse(page(['a', 'c'], '3'), 2, new Set(['a', 'b'])), /repeated asset entries/);

  const seen = new Set(['a', 'b']);
  const result = parse(page(['a', 'c'], '3'), 2, seen, true);
  assert.deepEqual(result.items.map((asset) => asset.id), ['c']);
  assert.equal(result.droppedRepeats, 1);
  assert.equal(result.nextPage, 3);
  assert.deepEqual([...seen], ['a', 'b', 'c']);

  // A page of only repeats may still say more pages follow.
  const onlyRepeats = parse(page(['a', 'b'], '3'), 2, new Set(['a', 'b']), true);
  assert.deepEqual(onlyRepeats.items, []);
  assert.equal(onlyRepeats.droppedRepeats, 2);
  assert.equal(onlyRepeats.nextPage, 3);

  // Nothing else is relaxed, even on a page that carries a repeat.
  const earlier = () => new Set(['a']);
  assert.throws(() => parse(page(['a', 'a'], null), 2, earlier(), true), /repeated asset entries/);
  assert.throws(() => parse(page(['a', 'c', 'd'], null), 2, earlier(), true), /oversized item page/);
  assert.throws(() => parse(page(['a', 'c'], '4'), 2, earlier(), true), /non-sequential next page/);
  assert.throws(() => parse(page([], '3'), 2, earlier(), true), /empty page with a continuation/);
  assert.throws(() => parse({ assets: { items: [{ id: 'a' }, { id: '' }], nextPage: null } }, 2, earlier(), true),
    /invalid asset entry/);
});

test('fixture: tied photos at a page boundary repeat without an ID tie-break and not with one', async () => {
  const reordering = offsetImmich(BOUNDARY_TIE);
  const page1 = await reordering.searchSmart({ page: 1, size: 2 });
  const page2 = await reordering.searchSmart({ page: 2, size: 2 });
  assert.deepEqual(page1.assets.items.map((asset) => asset.id), ['p1', 'p2']);
  assert.deepEqual(page2.assets.items.map((asset) => asset.id), ['p2', 'p4']);

  const stable = offsetImmich(BOUNDARY_TIE, { reorderTies: false });
  const stablePages = [];
  for (const page of [1, 2, 3]) {
    stablePages.push(...(await stable.searchSmart({ page, size: 2 })).assets.items.map((asset) => asset.id));
  }
  assert.deepEqual(stablePages, ['p1', 'p2', 'p3', 'p4', 'p5']);
});

test('a ranked read drops a photo an earlier page returned, keeps reading, and logs the count once', async (context) => {
  const log = repeatLogs(context);
  const immich = offsetImmich(BOUNDARY_TIE);

  const result = await searchAllAssets({ immich, config: CONFIG, query: 'beach', maxResults: null });

  // p3 was displaced by the repeat of p2 and is missing from this read.
  assert.deepEqual(result.assetIds, ['p1', 'p2', 'p4', 'p5']);
  assert.equal(new Set(result.assetIds).size, result.assetIds.length);
  assert.equal(result.truncated, false);
  assert.equal(result.reconciliationComplete, true);
  assert.deepEqual(immich.requests, [
    { kind: 'smart', page: 1, size: 2 },
    { kind: 'smart', page: 2, size: 2 },
    { kind: 'smart', page: 3, size: 2 },
  ]);
  assert.deepEqual(loggedRepeats(log), [
    '[Pictaria] Immich smart search returned 1 photo again on a later page; Pictaria dropped it and kept reading. '
      + 'A photo with the same score may be missing from these results.',
  ]);
});

test('a ranked read with a stable tie order returns every photo and logs nothing', async (context) => {
  const log = repeatLogs(context);
  const immich = offsetImmich(BOUNDARY_TIE, { reorderTies: false });

  const result = await searchAllAssets({ immich, config: CONFIG, query: 'beach', maxResults: null });

  assert.deepEqual(result.assetIds, ['p1', 'p2', 'p3', 'p4', 'p5']);
  assert.equal(loggedRepeats(log).length, 0);
});

test('a ranked read honours its limit when a repeat is dropped', async (context) => {
  const log = repeatLogs(context);
  const immich = offsetImmich(BOUNDARY_TIE);

  const result = await searchAllAssets({ immich, config: CONFIG, query: 'beach', maxResults: 3 });

  // The repeat does not count toward the limit: page 2 still supplies p4.
  assert.deepEqual(result.assetIds, ['p1', 'p2', 'p4']);
  assert.equal(result.truncated, true);
  assert.equal(result.reconciliationComplete, true);
  assert.deepEqual(immich.requests.map(({ page, size }) => [page, size]), [[1, 2], [2, 2]]);
  assert.equal(loggedRepeats(log).length, 1);
});

test('a ranked read carries on past a page of only repeats and still ends', async (context) => {
  const log = repeatLogs(context);
  const immich = offsetImmich(FOUR_WAY_TIE);

  const result = await searchAllAssets({ immich, config: CONFIG, query: 'beach', maxResults: null });

  assert.deepEqual(result.assetIds, ['t1', 't2', 'p5', 'p6']);
  assert.deepEqual(immich.requests.map(({ page }) => page), [1, 2, 3]);
  assert.deepEqual(loggedRepeats(log), [
    '[Pictaria] Immich smart search returned 2 photos again on a later page; Pictaria dropped them and kept reading. '
      + 'A photo with the same score may be missing from these results.',
  ]);
});

test('a smart search that only repeats itself still stops at the page limit', async (context) => {
  const log = repeatLogs(context);
  // Not real Immich behavior: every page repeats page 1 and claims more follow.
  let requests = 0;
  const immich = {
    async getServerVersion() { return IMMICH_4; },
    async listTags() { return []; },
    async searchSmart(body) {
      requests += 1;
      return { assets: { items: [{ id: 'a', type: 'IMAGE' }, { id: 'b', type: 'IMAGE' }], nextPage: String(body.page + 1) } };
    },
  };
  const config = { searchPageSize: 2, maxSearchPages: 4 };

  const all = await searchAllAssets({ immich, config, query: 'beach', maxResults: null });
  assert.deepEqual(all.assetIds, ['a', 'b']);
  assert.equal(all.truncated, true);
  assert.equal(all.reconciliationComplete, false);
  assert.equal(requests, 4);

  requests = 0;
  await assert.rejects(
    searchAllAssets({ immich, config, query: 'beach', maxResults: 3 }),
    (error) => error?.code === 'invalid_upstream_pagination' && /4-page traversal limit/.test(error.message),
  );
  assert.equal(requests, 4);

  requests = 0;
  const bestOf = await searchBestOfAssets({
    immich, config, enrichRepo: confirmingEnrichRepo([{ id: 'a' }, { id: 'b' }]), query: 'beach', maxResults: null,
  });
  assert.deepEqual(bestOf.assetIds, ['a', 'b']);
  assert.equal(bestOf.stats.cutoff, 'page-limit');
  assert.equal(requests, 4);

  assert.deepEqual(loggedRepeats(log).map((message) => message.match(/returned (\d+) photos/)[1]), ['6', '6', '6']);
});

test('a ranked run builds the album with each photo once', async (context) => {
  repeatLogs(context);
  const immich = offsetImmich(BOUNDARY_TIE);
  const store = memoryStore([{
    id: 'job-1', albumId: 'album-1', albumName: 'Beach', query: 'beach', filters: {}, smart: true,
    enabled: true, intervalDays: 7, includeAllResults: true, maxResults: null,
  }]);

  const job = await runSmartAlbumJob({ immich, store, config: CONFIG, jobId: 'job-1' });

  assert.equal(job.lastError, null);
  assert.deepEqual(immich.added, ['p1', 'p2', 'p4', 'p5']);
  assert.deepEqual(immich.removed, []);
  assert.equal(job.lastResult.rankedCount, 4);
});

test('a Best of read drops a photo an earlier page returned and logs the count once', async (context) => {
  const log = repeatLogs(context);
  const immich = offsetImmich(BOUNDARY_TIE);

  const result = await searchBestOfAssets({
    immich, config: CONFIG, enrichRepo: confirmingEnrichRepo(BOUNDARY_TIE), query: 'beach', maxResults: 10,
  });

  assert.deepEqual(result.assetIds, ['p1', 'p2', 'p4', 'p5']);
  assert.equal(result.stats.cutoff, 'exhausted');
  assert.equal(result.stats.pagesScanned, 3);
  assert.deepEqual(immich.requests.map(({ page, size }) => [page, size]), [[1, 2], [2, 2], [3, 2]]);
  assert.deepEqual(loggedRepeats(log), [
    '[Pictaria] Immich Best of search returned 1 photo again on a later page; Pictaria dropped it and kept reading. '
      + 'A photo with the same score may be missing from these results.',
  ]);
});

test('a Best of read carries on past a page of only repeats without counting it as a faded page', async (context) => {
  const log = repeatLogs(context);
  const immich = offsetImmich(FOUR_WAY_TIE);

  const result = await searchBestOfAssets({
    immich, config: CONFIG, enrichRepo: confirmingEnrichRepo(FOUR_WAY_TIE), query: 'beach', maxResults: 10,
  });

  assert.deepEqual(result.assetIds, ['t1', 't2', 'p5', 'p6']);
  assert.equal(result.stats.cutoff, 'exhausted');
  assert.equal(result.stats.pagesScanned, 3);
  assert.equal(loggedRepeats(log).length, 1);
});

test('a Best of album is built with each photo once', async (context) => {
  repeatLogs(context);
  const immich = offsetImmich(BOUNDARY_TIE);
  const store = memoryStore();

  const job = await createSmartAlbumJob({
    immich,
    store,
    config: CONFIG,
    enrichRepo: confirmingEnrichRepo(BOUNDARY_TIE),
    input: {
      query: 'beach', albumName: 'Best beach', smart: false, bestOf: true, intervalDays: 0,
      includeAllResults: false, maxResults: 10, filters: {},
    },
  });

  assert.equal(job.lastError, null);
  assert.deepEqual(immich.added, ['p1', 'p2', 'p4', 'p5']);
  assert.equal(job.lastResult.bestOf.cutoff, 'exhausted');
});

test('a photo repeated within one smart-search page is still refused', async (context) => {
  const log = repeatLogs(context);
  const immich = {
    async getServerVersion() { return IMMICH_4; },
    async listTags() { return []; },
    async searchSmart() {
      return { assets: { items: [{ id: 'a', type: 'IMAGE' }, { id: 'a', type: 'IMAGE' }], nextPage: null } };
    },
  };

  await assert.rejects(
    searchAllAssets({ immich, config: CONFIG, query: 'beach', maxResults: null }),
    (error) => error?.code === 'invalid_upstream_pagination' && /smart search returned repeated asset entries/.test(error.message),
  );
  await assert.rejects(
    searchBestOfAssets({ immich, config: CONFIG, enrichRepo: confirmingEnrichRepo([{ id: 'a' }]), query: 'beach', maxResults: 10 }),
    (error) => error?.code === 'invalid_upstream_pagination' && /Best of search returned repeated asset entries/.test(error.message),
  );
  assert.equal(loggedRepeats(log).length, 0);
});

test('a metadata search that repeats a photo across pages is still refused and leaves the album unchanged', async (context) => {
  const log = repeatLogs(context);
  const immich = offsetImmich(BOUNDARY_TIE, { reorderTies: false, reorderMetadataTies: true, members: ['old'] });

  await assert.rejects(
    searchAllAssets({ immich, config: CONFIG, filters: { city: 'Denver' }, maxResults: null }),
    (error) => error?.code === 'invalid_upstream_pagination' && /metadata search returned repeated asset entries/.test(error.message),
  );

  const store = memoryStore([{
    id: 'job-2', albumId: 'album-1', albumName: 'Denver', query: '', filters: { city: 'Denver' }, smart: true,
    enabled: true, intervalDays: 7, includeAllResults: true, maxResults: null,
  }]);
  await assert.rejects(
    runSmartAlbumJob({ immich, store, config: CONFIG, jobId: 'job-2' }),
    /repeated asset entries/,
  );
  assert.match(store.jobs[0].lastError, /repeated asset entries/);
  assert.deepEqual(immich.added, []);
  assert.deepEqual(immich.removed, []);
  assert.deepEqual([...immich.album], ['old']);
  assert.equal(loggedRepeats(log).length, 0);
});
