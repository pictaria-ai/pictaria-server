import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { followPages, skipToEarlierMonth } from '../../src/albums/months.mjs';
import { SmartAlbumScheduler } from '../../src/albums/scheduler.mjs';
import { UNREADABLE_MONTHS, normalizeFilters, searchAllAssets } from '../../src/albums/smartAlbums.mjs';
import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { createAlbumsRoutes } from '../../src/routes/albums.mjs';

// Months of a rule, in any year (PIC-566). Every photo and album is made up.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms) => new Date(ms).toISOString();
const INVALID = 'Choose months from 1 to 12, or leave months out for the whole year.';
const WITH_SEARCH = 'Months work only without a text search. Clear Immich Text Search to choose months.';

// A photo by its local time and UTC offset in hours: Immich stores the instant
// and the local time, and searches and sorts by the instant.
const photo = (id, local, offset = 0, extra = {}) => ({
  id, type: 'IMAGE', localDateTime: local, fileCreatedAt: iso(Date.parse(local) - offset * HOUR), ...extra,
});

// Immich's metadata search as in 3.1 and later, or before 3.1.
function fakeImmich(photos, { answer = null, version = { major: 4, minor: 0, patch: 1 }, order = (a, b) => b.fileCreatedAt.localeCompare(a.fileCreatedAt) } = {}) {
  const sorted = [...photos].sort((a, b) => order(a, b) || a.id.localeCompare(b.id));
  const immich = {
    answer,
    bodies: [],
    writes: [],
    members: new Set(),
    select(body) {
      return (body.albumIds ? sorted.filter(({ id }) => immich.members.has(id)) : sorted).filter((asset) => (
        (!body.visibility || body.visibility === 'timeline')
        && (!body.takenAfter || asset.fileCreatedAt >= body.takenAfter)
        && (!body.takenBefore || asset.fileCreatedAt <= body.takenBefore)
        && (!body.city || asset.city === body.city)
        && (body.personIds ?? []).every((id) => asset.personId === id)));
    },
    async getServerVersion() { return version; },
    async searchStatistics(body) { immich.bodies.push(body); return { total: immich.select(body).length }; },
    async searchMetadata(body) {
      immich.bodies.push(body);
      const from = (body.page - 1) * body.size;
      const found = immich.select(body);
      const items = found.slice(from, from + body.size);
      return { assets: { items: immich.answer?.(body, items) ?? items, nextPage: from + body.size < found.length ? String(body.page + 1) : null } };
    },
    async listTags() { return []; },
    async createAlbum(body) { immich.writes.push(body); return { id: 'album' }; },
    async addAssetsToAlbum(albumId, ids) { immich.writes.push(ids); for (const id of ids) immich.members.add(id); return ids.map((id) => ({ id, success: true })); },
    async removeAssetsFromAlbum(albumId, ids) { immich.writes.push(ids); for (const id of ids) immich.members.delete(id); return ids.map((id) => ({ id, success: true })); },
  };
  return immich;
}

const inMonths = (photos, months) => photos.filter(({ localDateTime }) => months.includes(Number(localDateTime.slice(5, 7)))).map(({ id }) => id).sort();

async function search(photos, filters, { size = 5, pages = 500, maxResults = null, ...options } = {}) {
  const immich = fakeImmich(photos, options);
  const result = await searchAllAssets({ immich, config: { searchPageSize: size, maxSearchPages: pages }, filters: { excludeTags: [], ...filters }, maxResults });
  return { immich, ids: [...result.assetIds].sort(), complete: result.reconciliationComplete, truncated: result.truncated, requests: immich.bodies.length };
}

// Repeatable random numbers.
function random(seed) {
  let value = seed;
  return (below) => { value = (value * 1103515245 + 12345) % 2147483648; return Math.floor(value / 2147483648 * below); };
}

function library(seed, count) {
  const next = random(seed);
  const offsets = [-12, -8, -5, 0, 1, 5.5, 9, 14];
  return Array.from({ length: count }, (_, index) => {
    // Many photos sit close to the start of a month, where the offset matters.
    const year = 2012 + next(12);
    const month = next(12);
    const local = next(3) === 0
      ? Date.UTC(year, month, 1) + (next(60) - 30) * HOUR
      : Date.UTC(year, month, 1 + next(28), next(24), next(60));
    return photo(`p${index}`, iso(local), offsets[next(offsets.length)], { city: ['Port Alder', 'Fernhill', 'Westmoor'][next(3)], personId: `person-${next(3)}` });
  });
}

test('a month rule finds exactly the photos a full read finds, with no more requests', async () => {
  const joined = [
    {},
    { cities: ['Port Alder', 'Fernhill'] },
    { people: [{ id: 'person-0' }, { id: 'person-1' }, { id: 'person-2' }], peopleMatchMode: 'any' },
    { cities: ['Port Alder', 'Westmoor'], people: [{ id: 'person-0' }, { id: 'person-1' }], peopleMatchMode: 'any' },
    { takenAfter: '2015-03-10', takenBefore: '2021-12-31' },
  ];
  let saved = 0;
  for (let seed = 1; seed <= 12; seed += 1) {
    const photos = library(seed, 40 + seed * 25);
    for (const months of [[12], [1], [12, 1, 2], [6, 7, 8], [6, 12], [1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]]) {
      for (const filters of joined) {
        const whole = await search(photos, filters);
        const chosen = await search(photos, { ...filters, months });
        const wholeIds = new Set(whole.ids);
        assert.deepEqual(chosen.ids, inMonths(photos.filter(({ id }) => wholeIds.has(id)), months));
        assert.equal(chosen.complete, true);
        assert.ok(chosen.requests <= whole.requests, `${chosen.requests} requests instead of ${whole.requests}`);
        saved += whole.requests - chosen.requests;
        // Reading only ever moves on to earlier photos.
        const starts = new Map();
        for (const { takenBefore = '9', page, city, personIds } of chosen.immich.bodies) {
          const key = `${city} ${personIds}`;
          assert.ok(takenBefore <= (starts.get(key) ?? '9') && (page > 1 || takenBefore !== starts.get(key)));
          starts.set(key, takenBefore);
        }
      }
    }
  }
  assert.ok(saved > 1000, 'skipping has to pay off');
});

test('the local date decides at both ends of a month and across the year end', async () => {
  // [local time, offset in hours, month it counts as]
  const edges = [
    ['2026-12-31T23:59:59.999Z', -12], ['2027-01-01T00:00:00.000Z', -12],
    ['2026-12-31T23:59:59.999Z', 14], ['2027-01-01T00:00:00.000Z', 14],
    ['2026-12-01T00:00:00.000Z', -12], ['2026-11-30T23:59:59.999Z', -12],
    ['2026-12-01T00:00:00.000Z', 14], ['2026-11-30T23:59:59.999Z', 14],
    // California on December 31 at 11 PM, and Berlin on January 1 at 12:30 AM.
    ['2025-12-31T23:00:00.000Z', -8], ['2026-01-01T00:30:00.000Z', 1],
  ].map(([local, offset], index) => photo(`edge${index}`, local, offset));
  // Photos of other months, so that skips land on every edge.
  const others = Array.from({ length: 24 }, (_, index) => photo(`other${index}`, iso(Date.UTC(2025, 1 + index, 15))));
  for (const size of [1, 2, 3, 7]) {
    for (const months of [[12], [1], [11], [12, 1], [11, 1]]) {
      const photos = [...edges, ...others];
      assert.deepEqual((await search(photos, { months }, { size })).ids, inMonths(photos, months), `months ${months}, pages of ${size}`);
    }
  }
});

test('a skip lands 14 hours after the month, and none happens inside the 14 hours', () => {
  const at = (value) => Date.parse(value);
  const endOfDecember = Date.parse('2026-01-01T13:59:59.999Z');
  assert.equal(skipToEarlierMonth(at('2026-06-15T00:00:00.000Z'), [12]), endOfDecember);
  assert.equal(skipToEarlierMonth(at('2026-01-01T14:00:00.000Z'), [12]), endOfDecember);
  assert.equal(skipToEarlierMonth(at('2026-01-01T13:59:59.999Z'), [12]), null);
  assert.equal(skipToEarlierMonth(at('2025-11-30T10:00:00.000Z'), [12]), null);
  assert.equal(skipToEarlierMonth(at('2025-11-30T09:59:59.999Z'), [12]), Date.parse('2025-01-01T13:59:59.999Z'));
});

test('an Immich that sorts differently is read in full instead of skipping', async () => {
  const photos = library(5, 120);
  const { ids, immich } = await search(photos, { months: [12] }, { order: (a, b) => a.fileCreatedAt.localeCompare(b.fileCreatedAt) });
  assert.deepEqual(ids, inMonths(photos, [12]));
  assert.equal(immich.bodies.some(({ takenBefore }) => takenBefore), false);

  // One page out of order is enough, also when the next one looks fine: here
  // both photos of the second page have the same time.
  const oldestFirst = (a, b) => a.fileCreatedAt.localeCompare(b.fileCreatedAt);
  const days = ['06-01', '06-02', '07-05', '07-05', '12-25'].map((day, index) => photo(`day${index}`, `2025-${day}T12:00:00.000Z`));
  assert.deepEqual((await search(days, { months: [12] }, { order: oldestFirst, size: 2 })).ids, ['day4']);
  // Photos with one same time, or a single one, do not show the order yet.
  const same = ['06-01', '06-01', '12-25'].map((day, index) => photo(`day${index}`, `2025-${day}T12:00:00.000Z`));
  for (const size of [1, 2]) {
    assert.deepEqual((await search(same, { months: [12] }, { order: oldestFirst, size })).ids, ['day2'], `pages of ${size}`);
  }
});

test('a page out of order after a skip stops the update, because photos can be missing', async (t) => {
  const page = (...days) => days.map((day) => ({ fileCreatedAt: `${day}T00:00:00.000Z` }));
  const outOfOrder = /inconsistent capture-date ordering or bounds/;
  for (const after of [page('2026-03-01'), page('2025-12-01', '2025-12-02'), [{ fileCreatedAt: null }]]) {
    const next = followPages([12]);
    assert.equal(next(page('2026-06-15', '2026-06-14')), Date.parse('2026-01-01T13:59:59.999Z'));
    // The first of these is later than the search asked for.
    assert.throws(() => next(after), outOfOrder);
  }
  // Also when it is the last page.
  const few = ['2025-12-01', '2025-12-02', '2026-06-14', '2026-06-15'].map((day) => photo(day, `${day}T00:00:00.000Z`));
  const answer = (body, items) => (body.takenBefore ? items.reverse() : items);
  await assert.rejects(search(few, { months: [12] }, { size: 2, answer }), outOfOrder);

  const photos = library(6, 200);
  const { call, app, immich } = await fixture(t, photos, { searchPageSize: 5, maxSearchPages: 500 });
  const { body: { job } } = await call('POST', '/jobs', { ...RULE, filters: { months: [12] } });
  const members = [...immich.members];
  for (const change of [(items) => items.reverse(), (items) => items.map((item) => ({ ...item, fileCreatedAt: '2030-01-01T00:00:00.000Z' }))]) {
    immich.answer = (body, items) => (body.takenBefore && !body.albumIds ? change(items) : items);
    const { status, body } = await call('POST', `/jobs/${job.id}/run`);
    assert.deepEqual([status, body.error.message], [502, 'Immich returned inconsistent capture-date ordering or bounds. Album membership was left unchanged.']);
    assert.deepEqual([...immich.members], members);
  }
  immich.answer = null;
  assert.equal((await call('POST', `/jobs/${job.id}/run`)).status, 200);
  assert.equal((await app.store.getJob(job.id)).lastError, null);
});

test('a photo whose date cannot be read stops the update, and the album keeps its photos', async (t) => {
  const photos = library(8, 40);
  const { call, immich } = await fixture(t, photos);
  const { body: { job } } = await call('POST', '/jobs', { ...RULE, filters: { months: [12] } });
  const members = [...immich.members];
  immich.answer = (body, items) => (body.albumIds ? items : items.map(({ id, type }) => ({ id, type, createdAt: '2026-01-01T00:00:00.000Z' })));
  const { status, body } = await call('POST', `/jobs/${job.id}/run`);
  assert.deepEqual([status, body.error.message], [502, 'Immich returned missing or unsupported capture timestamps. Album membership was left unchanged.']);
  assert.deepEqual([...immich.members], members);
});

test('reading stops at "Taken From", at the limit, and at a page limit that counts again after each skip', async () => {
  const photos = [
    ...Array.from({ length: 30 }, (_, index) => photo(`june${index}`, iso(Date.UTC(2026, 5, 1 + index % 28)))),
    ...Array.from({ length: 30 }, (_, index) => photo(`dec${index}`, iso(Date.UTC(2025, 11, 1 + index % 28)))),
    ...Array.from({ length: 6 }, (_, index) => photo(`may${index}`, iso(Date.UTC(2025, 4, 10 + index)))),
    ...Array.from({ length: 30 }, (_, index) => photo(`old${index}`, iso(Date.UTC(2024, 11, 1 + index % 28)))),
  ];
  const since = await search(photos, { months: [12], takenAfter: '2026-02-01' });
  assert.deepEqual([since.ids, since.complete, since.requests], [[], true, 1]);

  const top = await search(photos, { months: [12] }, { maxResults: 8, size: 10 });
  assert.equal(top.ids.length, 8);
  assert.ok(top.ids.every((id) => id.startsWith('dec')), 'the newest ones');
  assert.equal(top.requests, 2);
  assert.deepEqual([top.truncated, top.complete], [true, true]);
  // The same when all of them fit in the last page.
  for (const [maxResults, truncated] of [[1, true], [30, true], [60, false], [61, false]]) {
    const { ids, ...result } = await search(photos, { months: [12] }, { maxResults, size: 1000 });
    assert.deepEqual([ids.length, result.truncated, result.complete], [Math.min(maxResults, 60), truncated, true]);
  }
  assert.ok(top.immich.bodies.every(({ size }) => size === 10), 'whole pages: a Top 8 can have to look at many more photos');

  // Seven pages of 5 for each December: more in total than the page limit.
  const both = await search(photos, { months: [12] }, { pages: 7 });
  assert.deepEqual([both.ids.length, both.complete], [60, true]);
  const cut = await search(photos, { months: [12] }, { pages: 4 });
  assert.deepEqual([cut.ids.length, cut.complete], [20, false]);
});

test('Immich before 3.1, or of unknown version, reads everything and keeps the chosen months', async () => {
  const photos = library(7, 60);
  for (const version of [{ major: 2, minor: 7, patch: 5 }, { major: 3, minor: 0, patch: 2 }]) {
    const { ids, complete } = await search(photos, { months: [12, 1, 2] }, { version, size: 1000 });
    assert.deepEqual([ids, complete], [inMonths(photos, [12, 1, 2]), true]);
  }
  for (const version of [{ major: 3, minor: 1, patch: 0 }, { major: 5, minor: 0, patch: 0 }]) {
    const { ids, immich } = await search(photos, { months: [12] }, { version });
    assert.deepEqual(ids, inMonths(photos, [12]));
    assert.ok(immich.bodies.some(({ takenBefore }) => takenBefore), 'skips');
  }
});

async function fixture(t, photos = [], config = { searchPageSize: 1000, maxSearchPages: 25 }) {
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'error', () => {});
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-album-months-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'albums.json');
  const open = () => new SmartAlbumStore(file, { installationSecret: Buffer.alloc(32, 7) });
  const immich = fakeImmich(photos);
  const app = { store: open() };
  return {
    app, file, immich, config,
    restart() { app.store = open(); },
    edit(change) { const state = JSON.parse(readFileSync(file, 'utf8')); change(state.jobs); writeFileSync(file, JSON.stringify(state)); app.store = open(); },
    async call(method, path, body) {
      const data = body ? JSON.stringify(body) : '';
      const request = Object.assign(Readable.from([data]), { method, headers: data ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(data)) } : {} });
      const response = { writeHead(status) { this.status = status; }, end(text) { this.body = text ? JSON.parse(text) : null; } };
      const route = createAlbumsRoutes({ immich, store: app.store, config: { albums: config }, requireImmich: () => true });
      try {
        await route(request, response, new URL(`http://fixture/api/albums${path}`));
      } catch (error) {
        return { status: error.status, body: { error: { message: error.message } } };
      }
      return response;
    },
  };
}

const RULE = { albumName: 'Decembers', smart: true, intervalDays: 7, includeAllResults: true, query: '' };

test('months are stored once each in order, and the whole year is stored as no months', async (t) => {
  const { call, app, file, restart } = await fixture(t, library(3, 50));
  for (const [months, stored] of [[[12], [12]], [[2, 12, 1], [1, 2, 12]], [[1, 12, 2, 12], [1, 2, 12]], [[12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1], undefined]]) {
    const { status, body } = await call('POST', '/jobs', { ...RULE, filters: { months, city: 'Port Alder' } });
    assert.equal(status, 201);
    assert.deepEqual(body.job.filters.months, stored);
    assert.equal(Object.hasOwn(body.job.filters, 'months'), stored !== undefined);
  }
  const before = readFileSync(file, 'utf8');
  restart();
  const jobs = await app.store.listJobs();
  assert.equal(readFileSync(file, 'utf8'), before, 'loading changes nothing');
  assert.ok(jobs.every((job) => job.enabled && !job.scheduleQuarantined));

  // The order of the clicks does not change what is signed.
  assert.equal(JSON.stringify(normalizeFilters({ months: [12, 1, 2] })), JSON.stringify(normalizeFilters({ months: [2, 12, 1] })));
  assert.equal(Object.hasOwn(normalizeFilters({ city: 'Port Alder' }), 'months'), false);
});

test('create and Preview refuse a bad month list, and months with a text search or Best of', async (t) => {
  const { call, app, immich } = await fixture(t);
  for (const months of [[], [0], [13], [1.5], ['12'], [null], 12, 'December', null, {}, [12, 13]]) {
    for (const path of ['/jobs', '/preview']) {
      const { status, body } = await call('POST', path, { ...RULE, filters: { months, city: 'Port Alder' } });
      assert.deepEqual([status, body.error.message], [400, INVALID], `${path} ${JSON.stringify(months)}`);
    }
  }
  // Also all twelve, which a rule without a text search stores as no months.
  for (const months of [[12], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]]) {
    for (const bestOf of [false, true]) {
      for (const path of ['/jobs', '/preview']) {
        const { status, body } = await call('POST', path, { ...RULE, query: 'snow', bestOf, filters: { months } });
        assert.deepEqual([status, body.error?.message], [400, WITH_SEARCH]);
      }
    }
  }
  assert.deepEqual([await app.store.listJobs(), immich.bodies, immich.writes], [[], [], []]);
});

test('a month rule fills, previews and updates its album', async (t) => {
  const photos = library(9, 200);
  const { call, app, immich, config } = await fixture(t, photos);
  const preview = await call('POST', '/preview', { ...RULE, filters: { months: [12] } });
  assert.equal(preview.body.rankedCount, inMonths(photos, [12]).length);
  const { body: { job } } = await call('POST', '/jobs', { ...RULE, filters: { months: [12] } });
  assert.match(immich.writes[0].description, /Filters: months=Dec\. All results\./);
  assert.deepEqual([...immich.members].sort(), inMonths(photos, [12]));

  // A June photo added by hand leaves, and a December photo comes back.
  const [june] = inMonths(photos, [6]);
  const [december] = inMonths(photos, [12]);
  immich.members.add(june);
  immich.members.delete(december);
  await new SmartAlbumScheduler({ immich, store: app.store, config }).tick(new Date(Date.now() + 8 * DAY));
  assert.deepEqual([...immich.members].sort(), inMonths(photos, [12]));
  assert.equal((await app.store.getJob(job.id)).lastError, null);
});

test('a rule whose months cannot be read stops alone and never takes the whole year', async (t) => {
  for (const damaged of [[], null, 'December', [13], ['12'], [12, null], 12, { 0: 12 }]) {
    await t.test(JSON.stringify(damaged), async (t) => {
      const photos = library(4, 80);
      const { call, app, immich, edit, config, restart } = await fixture(t, photos);
      const { body: { job } } = await call('POST', '/jobs', { ...RULE, filters: { months: [12] } });
      const other = (await call('POST', '/jobs', { ...RULE, albumName: 'Port Alder', filters: { city: 'Port Alder' } })).body.job;
      edit((jobs) => { jobs[0].filters.months = damaged; });
      immich.writes.length = 0;
      immich.members = new Set(inMonths(photos, [12]));

      // Said at once, and the other rule keeps its schedule.
      let { jobs } = (await call('GET', '/jobs')).body;
      assert.deepEqual([jobs[0].lastError, jobs[0].scheduleQuarantined, jobs[0].enabled], [UNREADABLE_MONTHS, true, false]);
      assert.deepEqual([jobs[1].lastError, jobs[1].scheduleQuarantined, jobs[1].enabled], [null, false, true]);

      const writes = () => immich.writes.flat().length;
      assert.deepEqual(await call('POST', `/jobs/${job.id}/run`).then(({ status, body }) => [status, body.error.message]), [400, UNREADABLE_MONTHS]);
      for (const body of [{ smart: true, enabled: true }, { intervalDays: 3, smart: true, enabled: true }]) {
        const { status, body: answer } = await call('PATCH', `/jobs/${job.id}`, body);
        assert.deepEqual([status, answer.error], [409, { code: 'months_unreadable', message: UNREADABLE_MONTHS }]);
      }
      // Even a schedule that got through would not update the album.
      await app.store.updateJob(job.id, () => ({ enabled: true, nextRunAt: iso(Date.now()) }), { confirmSchedule: true });
      await app.store.updateJob(other.id, () => ({ enabled: false }));
      await new SmartAlbumScheduler({ immich, store: app.store, config }).tick(new Date(Date.now() + DAY));
      assert.equal(writes(), 0);
      assert.deepEqual([...immich.members].sort(), inMonths(photos, [12]));
      ({ jobs } = (await call('GET', '/jobs')).body);
      assert.deepEqual([jobs[0].lastError, jobs[0].notUpdating, jobs[0].refusedByLimit], [UNREADABLE_MONTHS, true, false], 'no limit was the reason');
      restart();
      assert.deepEqual((await app.store.getJob(job.id)).filters.months, damaged, 'kept as it is in the file');
    });
  }
});

test('months next to a text search or Best of in a saved file stop that rule too', async (t) => {
  // The last one is no rule Pictaria saves: Best of needs a text search.
  for (const [query, bestOf] of [['snow', false], ['snow', true], ['', true]]) {
    const { call, app, edit, immich } = await fixture(t, library(4, 80));
    const { body: { job } } = await call('POST', '/jobs', { ...RULE, filters: { months: [12] } });
    edit(([saved]) => Object.assign(saved, { query, bestOf }));
    immich.writes.length = 0;
    immich.searchSmart = async () => assert.fail('no search');
    const [listed] = (await call('GET', '/jobs')).body.jobs;
    assert.deepEqual([listed.lastError, listed.scheduleQuarantined], [UNREADABLE_MONTHS, true]);
    const enabled = await call('PATCH', `/jobs/${job.id}`, { smart: true, enabled: true });
    assert.deepEqual([enabled.status, enabled.body.error?.code], [409, 'months_unreadable']);
    const run = await call('POST', `/jobs/${job.id}/run`);
    assert.deepEqual([run.status, run.body.error?.message], [400, UNREADABLE_MONTHS]);
    assert.deepEqual([immich.writes, (await app.store.getJob(job.id)).enabled], [[], false]);
  }
});

test('the texts for a rule that is too large name months only for a month rule', async (t) => {
  // 501 requests: one page of one photo each.
  const photos = Array.from({ length: 600 }, (_, index) => photo(`p${index}`, iso(Date.UTC(2025, 11, 20) - index * 60_000)));
  for (const [filters, words] of [[{ months: [12] }, 'fewer months, people, tags, cities or countries'], [{ make: '' , state: '', takenAfter: '2001-01-01' }, 'fewer people, tags, cities or countries']]) {
    const { call, config } = await fixture(t, photos);
    Object.assign(config, { searchPageSize: 1, maxSearchPages: 600 });
    const { body } = await call('POST', '/preview', { ...RULE, filters: { excludeTags: [], ...filters } });
    assert.equal(body.error.message, `Reading stopped at 500 Immich requests, the most one update can make. Use ${words}.`);
  }
});
