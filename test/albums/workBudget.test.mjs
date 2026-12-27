import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SmartAlbumScheduler } from '../../src/albums/scheduler.mjs';
import {
  assertSmartAlbumWorkBudget,
  createSmartAlbumJob,
  describeJobUpdates,
  normalizeFilters,
  previewSearch,
  runSmartAlbumJob,
} from '../../src/albums/smartAlbums.mjs';
import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { createAlbumsRoutes } from '../../src/routes/albums.mjs';

const config = { searchPageSize: 1000, maxSearchPages: 25 };
const names = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix} ${index}`);
const HIDDEN = { id: 'tag-hidden', name: 'frame/never-show', value: 'frame/never-show' };
const AUTUMN = { id: 'tag-autumn', name: 'Autumn', value: 'Autumn' };
const SEVENTEEN_CITIES = { tags: [AUTUMN], cities: names('City', 17), excludeTags: [HIDDEN] };
const FIFTEEN_THOUSAND_SEARCHES = {
  peopleMatchMode: 'any', personIds: names('person', 25), cities: names('City', 25),
  tagMatchMode: 'any', tagIds: names('tag', 25), excludeTags: [HIDDEN],
};
const REFUSED = 'This album needs up to 15,628 searches in Immich, and one update can make 500. '
  + 'Create a new album with fewer people, tags, cities or countries. Photos already in this album stay.';

const plan = (filters, options) => assertSmartAlbumWorkBudget({ config, filters: normalizeFilters(filters), ...options }).plannedSearches;

// A made-up library: every matching search returns its own photosPerSearch
// photos, in pages, and every read and write is counted.
function fakeImmich({ photosPerSearch = 22, version = { major: 4, minor: 0, patch: 1 }, tags = [HIDDEN, AUTUMN], onRead = () => {} } = {}) {
  const calls = { reads: 0, writes: 0, created: 0 };
  const members = new Set();
  const read = () => { calls.reads += 1; onRead(); };
  const succeed = (ids) => ids.map((id) => ({ id, success: true }));
  return {
    calls,
    members,
    async getServerVersion() { read(); return version; },
    async listTags() { read(); return tags; },
    async searchMetadata(body) {
      read();
      const start = (body.page - 1) * body.size;
      if (body.albumIds) {
        const items = [...members].slice(start, start + body.size).map((id) => ({ id, type: 'IMAGE' }));
        return { assets: { items, nextPage: members.size > start + body.size ? String(body.page + 1) : null } };
      }
      if (body.tagIds?.[0] === HIDDEN.id) return { assets: { items: [], nextPage: null } };
      const count = Math.max(0, Math.min(body.size, photosPerSearch - start));
      const key = [body.personIds, body.city, body.tagIds].join('/');
      return { assets: {
        items: Array.from({ length: count }, (_, index) => ({ id: `${key}#${start + index}`, type: 'IMAGE' })),
        nextPage: start + count < photosPerSearch ? String(body.page + 1) : null,
      } };
    },
    async createAlbum() { calls.created += 1; return { id: 'album' }; },
    async addAssetsToAlbum(albumId, ids) { calls.writes += 1; ids.forEach((id) => members.add(id)); return succeed(ids); },
    async removeAssetsFromAlbum(albumId, ids) { calls.writes += 1; ids.forEach((id) => members.delete(id)); return succeed(ids); },
  };
}

async function savedAlbum(t, filters, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-album-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'albums.json');
  const store = new SmartAlbumStore(file, { installationSecret: Buffer.alloc(32, 7) });
  const due = '2026-08-14T09:00:00.000Z';
  await store.addJob({
    id: 'rule', albumId: 'album', albumName: 'Autumn by the coast', query: '', filters,
    smart: true, enabled: true, intervalDays: 7, includeAllResults: true,
    lastRunAt: due, lastSuccessAt: due, nextRunAt: due, ...options,
  });
  return { store, file, due };
}

test('an album with 17 cities is counted by its searches and updates', async (t) => {
  assert.equal(plan(SEVENTEEN_CITIES), 20);

  const immich = fakeImmich();
  const { store } = await savedAlbum(t, SEVENTEEN_CITIES);
  const job = await runSmartAlbumJob({ immich, store, config, jobId: 'rule' });
  assert.equal(job.lastError, null);
  assert.equal(job.lastResult.rankedCount, 17 * 22);
  assert.equal(job.lastResult.reconciliationComplete, true);
  assert.equal(immich.members.size, 17 * 22);
  // 17 cities, the exclusion, the album, the tag list and the version.
  assert.equal(immich.calls.reads, 21);
});

test('one exclusion tag saved with an ID and a value counts once', () => {
  const base = plan({ cities: ['A'], excludeTags: [] });
  assert.equal(base, 2); // the city and the album
  assert.equal(plan({ cities: ['A'] }), base + 2); // the default tag and the tag list
  assert.equal(plan({ cities: ['A'], excludeTags: [HIDDEN] }), base + 2);
  assert.equal(plan({ cities: ['A'], excludeTags: [{ ...HIDDEN, id: '' }] }), base + 2);
  assert.equal(plan({ cities: ['A'], excludeTagIds: ['one'] }), base + 1); // no tag list needed
  assert.equal(plan({ cities: ['A'], excludeTags: [HIDDEN, { id: 'two', name: 'private', value: 'private' }, { value: 'work' }] }), base + 4);
  // Immich tags are matched without regard to case, so these are one search too.
  assert.equal(plan({ cities: ['A'], excludeTagValues: ['private', 'Private', 'PRIVATE'] }), base + 2);
  assert.equal(plan({ cities: ['A'], excludeTags: [HIDDEN, { value: 'Frame/Never-Show' }] }), base + 2);
  // The stored form of a rule gives the same count.
  assert.equal(plan(normalizeFilters({ cities: ['A'], excludeTags: [HIDDEN] })), base + 2);
});

test('an exclusion that turns out to be two tags is counted again before any search', async (t) => {
  // Both tags were renamed, and other tags took their old names.
  const saved = [{ id: 'one', name: 'private', value: 'private' }, { id: 'two', name: 'work', value: 'work' }];
  const tags = [{ id: 'one', value: 'home' }, { id: 'two', value: 'office' }, { id: 'three', value: 'private' }, { id: 'four', value: 'work' }];
  const filters = {
    peopleMatchMode: 'any', personIds: names('person', 5), cities: names('City', 9),
    tagMatchMode: 'any', tagIds: names('tag', 11), excludeTags: saved,
  };
  assert.equal(plan(filters), 499);
  const immich = fakeImmich({ tags });
  const { store } = await savedAlbum(t, filters);
  await assert.rejects(runSmartAlbumJob({ immich, store, config, jobId: 'rule' }), /up to 501 searches/);
  assert.deepEqual(immich.calls, { reads: 1, writes: 0, created: 0 });
});

test('exclusions sent as separate IDs and values are not refused before the tags are known', async (t) => {
  // The API accepts them without saying which value belongs to which ID.
  const tags = [{ id: 'one', value: 'private' }, { id: 'two', value: 'work' }];
  const combinations = { peopleMatchMode: 'any', personIds: names('person', 5), cities: names('City', 9), tagMatchMode: 'any', tagIds: names('tag', 11) };
  const separate = { ...combinations, excludeTagIds: ['one', 'two'], excludeTagValues: ['private', 'work'] };
  const immich = fakeImmich({ tags });
  const { store } = await savedAlbum(t, separate);
  await runSmartAlbumJob({ immich, store, config, jobId: 'rule' });
  assert.equal(immich.calls.reads, 500); // 495 + 2 exclusions + the tag list, the album and the version
  assert.equal(immich.members.size, 495 * 22);

  // Four different tags really are too many: only the tag list is read.
  const other = fakeImmich({ tags: [{ id: 'three', value: 'private' }, { id: 'four', value: 'work' }] });
  await assert.rejects(previewSearch({ immich: other, config, filters: separate, includeAllResults: true }), /up to 501 searches/);
  assert.equal(other.calls.reads, 1);
});

test('preview, create and update use the same count', async (t) => {
  const limits = { peopleMatchMode: 'any', personIds: names('person', 20), excludeTags: [HIDDEN] };
  const fits = { ...limits, cities: names('City', 24) }; // 480 + 3
  const tooMany = { ...limits, cities: names('City', 25) }; // 500 + 3
  for (const savedAlbumRun of [false, true]) {
    assert.equal(plan(fits, { savedAlbum: savedAlbumRun }), 483);
    assert.throws(() => plan(tooMany, { savedAlbum: savedAlbumRun }), /up to 503 searches/);
  }

  const immich = fakeImmich();
  const input = { query: '', albumName: 'Too large', smart: true, intervalDays: 7, includeAllResults: true, filters: tooMany };
  const message = 'This album needs up to 503 searches in Immich, and one update can make 500. Use fewer people, tags, cities or countries.';
  const { store } = await savedAlbum(t, tooMany);
  await assert.rejects(previewSearch({ immich, config, filters: tooMany, includeAllResults: true }), { status: 400, message });
  await assert.rejects(createSmartAlbumJob({ immich, store, config, input }), { status: 400, message });
  assert.deepEqual(immich.calls, { reads: 0, writes: 0, created: 0 });
  assert.equal((await store.listJobs()).length, 1);
});

test('every album the old page count accepted on an update is still accepted', () => {
  // The count before PIC-558: pages x (searches + exclusions + album) + the tag list.
  const exclusions = [[undefined, 1, 1], [[], 0, 0], [[HIDDEN], 2, 1], [[HIDDEN, { value: 'work' }], 3, 1]];
  let checked = 0;
  for (const pages of [1, 2, 5, 10, 25, 100, 166, 250]) {
    for (let people = 1; people <= 25; people += 1) for (let cities = 1; cities <= 25; cities += 1) {
      for (const [excludeTags, oldExclusions, tagList] of exclusions) {
        if (pages * (people * cities + oldExclusions + 1) + tagList > 500) continue;
        const filters = normalizeFilters({ peopleMatchMode: 'any', personIds: names('p', people), cities: names('c', cities), ...(excludeTags && { excludeTags }) });
        assertSmartAlbumWorkBudget({ config: { maxSearchPages: pages }, filters });
        checked += 1;
      }
    }
  }
  assert.ok(checked > 1000);
});

test('raising the page limit does not refuse an ordinary album', () => {
  const filters = normalizeFilters({ cities: ['A'] });
  assert.equal(assertSmartAlbumWorkBudget({ config: { maxSearchPages: 500 }, filters }).plannedSearches, 4);
  assert.equal(assertSmartAlbumWorkBudget({ config: { maxSearchPages: 500 }, query: 'sunset', filters: normalizeFilters({}) }).plannedSearches, 4);
});

test('a scheduled album that is really too large is refused without any Immich request', async (t) => {
  const { store, file, due } = await savedAlbum(t, FIFTEEN_THOUSAND_SEARCHES);
  const immich = fakeImmich();
  const log = t.mock.method(console, 'error', () => {});
  const scheduler = new SmartAlbumScheduler({ immich, store, config });

  await scheduler.tick();
  assert.deepEqual(immich.calls, { reads: 0, writes: 0, created: 0 });
  assert.equal(log.mock.callCount(), 1);
  const job = await store.getJob('rule');
  assert.equal(job.lastError, REFUSED);
  assert.equal(job.lastSuccessAt, due);
  assert.ok(new Date(job.nextRunAt) > new Date(Date.now() + 6 * 86_400_000), 'the next try waits for the normal interval');
  await scheduler.tick();
  assert.equal(log.mock.callCount(), 1);

  assert.deepEqual(describeJobUpdates(job), { notUpdating: true, waitingForImmich: false, refusedByLimit: true });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /notUpdating|waitingForImmich|refusedByLimit/);
});

test('an album that passes the search count still stops at 500 real requests, before any write', async (t) => {
  const filters = { cities: names('City', 25), excludeTags: [HIDDEN] };
  assert.equal(plan(filters), 28);
  const { store } = await savedAlbum(t, filters);
  const immich = fakeImmich({ photosPerSearch: 24_900 });
  const message = 'The update stopped at 500 Immich requests, the most one update can make. '
    + 'Create a new album with fewer people, tags, cities or countries. Photos already in this album stay.';
  await assert.rejects(runSmartAlbumJob({ immich, store, config, jobId: 'rule' }), { message });
  assert.deepEqual(immich.calls, { reads: 500, writes: 0, created: 0 });
  assert.deepEqual(describeJobUpdates(await store.getJob('rule')), { notUpdating: true, waitingForImmich: false, refusedByLimit: true });
});

test('the time and photo limits stop an update with their own text and no write', async (t) => {
  await t.test('5 minutes', async (t) => {
    const { store } = await savedAlbum(t, SEVENTEEN_CITIES);
    let clock = 0;
    t.mock.method(performance, 'now', () => clock);
    const immich = fakeImmich({ onRead: () => { clock += 30_000; } });
    await assert.rejects(runSmartAlbumJob({ immich, store, config, jobId: 'rule' }), {
      message: 'The update stopped after 5 minutes, the longest one update can take. Immich may be busy, so choose Run to try again. '
        + 'If it happens again, create a new album with fewer people, tags, cities or countries. Photos already in this album stay.',
    });
    assert.deepEqual(immich.calls, { reads: 10, writes: 0, created: 0 });
    assert.equal(describeJobUpdates(await store.getJob('rule')).refusedByLimit, true);
  });

  await t.test('500,000 photos', async (t) => {
    // With pages of at most 1,000 photos the 500 requests always run out
    // first. Larger pages reach this second guard.
    const { store } = await savedAlbum(t, SEVENTEEN_CITIES);
    const immich = fakeImmich({ photosPerSearch: 40_000 });
    await assert.rejects(runSmartAlbumJob({ immich, store, config: { ...config, searchPageSize: 5000 }, jobId: 'rule' }), {
      message: 'The update stopped at 500,000 photos, the most one update can read. '
        + 'Create a new album with fewer people, tags, cities or countries, or a shorter date range. Photos already in this album stay.',
    });
    assert.equal(immich.calls.writes, 0);
    assert.equal(describeJobUpdates(await store.getJob('rule')).refusedByLimit, true);
  });
});

test('a limit that stops preview or create partway has its own text and creates nothing', async (t) => {
  const filters = { cities: names('City', 25), excludeTags: [HIDDEN] };
  const input = { query: '', albumName: 'Too large', smart: true, intervalDays: 7, includeAllResults: true, filters };
  const cases = [
    { photosPerSearch: 24_900, reads: 500,
      message: 'Reading stopped at 500 Immich requests, the most one update can make. Use fewer people, tags, cities or countries.' },
    { msPerRead: 30_000, reads: 10,
      message: 'Reading stopped after 5 minutes, the longest one update can take. Immich may be busy, so try again. '
        + 'If it happens again, use fewer people, tags, cities or countries.' },
    { photosPerSearch: 40_000, searchPageSize: 5000,
      message: 'Reading stopped at 500,000 photos, the most one update can read. '
        + 'Use fewer people, tags, cities or countries, or a shorter date range.' },
  ];
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const { store } = await savedAlbum(t, SEVENTEEN_CITIES);
  for (const { message, photosPerSearch = 22, msPerRead = 0, searchPageSize = 1000, reads } of cases) {
    for (const start of [
      (immich, albums) => previewSearch({ immich, config: albums, filters, includeAllResults: true }),
      (immich, albums) => createSmartAlbumJob({ immich, store, config: albums, input }),
    ]) {
      const immich = fakeImmich({ photosPerSearch, onRead: () => { clock += msPerRead; } });
      await assert.rejects(start(immich, { ...config, searchPageSize }), { message });
      if (reads) assert.equal(immich.calls.reads, reads);
      assert.equal(immich.calls.created + immich.calls.writes, 0);
    }
  }
  assert.equal((await store.listJobs()).length, 1);
});

test('an album that outgrew the pages of one search is refused by a limit too', async (t) => {
  const small = { searchPageSize: 10, maxSearchPages: 2 };
  const immich = fakeImmich({ photosPerSearch: 15 });
  const { store } = await savedAlbum(t, { cities: ['A', 'B'], excludeTags: [] });
  await runSmartAlbumJob({ immich, store, config: small, jobId: 'rule' });
  assert.equal(immich.members.size, 30);
  const writes = immich.calls.writes;
  await assert.rejects(runSmartAlbumJob({ immich, store, config: small, jobId: 'rule' }), {
    message: 'Immich Smart Album membership search exceeded its 2-page traversal limit.',
  });
  assert.equal(immich.calls.writes, writes);
  assert.deepEqual(describeJobUpdates(await store.getJob('rule')), { notUpdating: true, waitingForImmich: false, refusedByLimit: true });
  const legacy = 'Immich blanket-exclusion search reached its 104-request legacy traversal limit.';
  assert.equal(describeJobUpdates({ lastError: legacy }).refusedByLimit, true);
});

test('a saved album with too many filter values is refused by a limit too', async (t) => {
  // Saved before the limit on filter values existed: it still loads.
  const { store } = await savedAlbum(t, { cities: names('City', 26), excludeTags: [HIDDEN] });
  const immich = fakeImmich();
  await assert.rejects(runSmartAlbumJob({ immich, store, config, jobId: 'rule' }), { message: 'cities is limited to 25 entries.' });
  assert.equal(immich.calls.reads, 0);
  assert.equal(describeJobUpdates(await store.getJob('rule')).refusedByLimit, true);
});

test('only scheduled albums count as not updating', () => {
  const scheduled = { smart: true, enabled: true, lastError: null, lastHold: null };
  const count = (job) => describeJobUpdates({ ...scheduled, ...job }).notUpdating;
  assert.equal(count({}), false);
  assert.equal(count({ lastError: 'Immich request failed' }), true);
  assert.equal(count({ lastHold: { message: 'held' } }), true);
  assert.equal(count({ lastError: 'Immich request failed', enabled: false }), false);
  assert.equal(count({ lastError: 'Immich request failed', smart: false }), false);
  assert.equal(count({ lastError: 'Immich request failed', enabled: false, scheduleQuarantined: true }), false);
  assert.equal(describeJobUpdates({ ...scheduled, lastError: 'Immich request failed' }).refusedByLimit, false);
  // A damaged value in one rule must not take the whole list down.
  assert.deepEqual(describeJobUpdates({ ...scheduled, lastError: { message: 'x' } }), { notUpdating: true, waitingForImmich: false, refusedByLimit: false });
  // Refused before PIC-558: the next try can succeed, so the page may say so.
  assert.equal(describeJobUpdates({ ...scheduled, lastError: 'Smart Album filters could require 501 upstream requests; the limit is 500.' }).refusedByLimit, false);
});

test('the rules list carries the derived state', async (t) => {
  const { store } = await savedAlbum(t, SEVENTEEN_CITIES, { lastError: REFUSED });
  const route = createAlbumsRoutes({ immich: fakeImmich(), store, config: { albums: config }, requireImmich: () => true });
  let body;
  await route({ method: 'GET', headers: {} }, { writeHead() {}, end(value) { body = JSON.parse(value); } }, { pathname: '/api/albums/jobs' });
  assert.equal(body.jobs[0].notUpdating, true);
  assert.equal(body.jobs[0].refusedByLimit, true);
  assert.equal(body.jobs[0].scheduleConfirmation, undefined);
});
