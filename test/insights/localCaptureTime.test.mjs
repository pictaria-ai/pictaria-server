import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { InsightsRepository } from '../../src/insights/repository.mjs';
import {
  INSIGHTS_DAY_BASIS,
  InsightsCollector,
  createInsightsSweepBudget,
  mapAsset,
} from '../../src/insights/collector.mjs';
import { localDayInstantWindow, pickCaptureTime } from '../../src/insights/dates.mjs';
import {
  countLocalDays,
  createInsightsRoutes,
  normalizeSliceFilters,
  resolveSliceAssetIds,
  searchCitiesPage,
} from '../../src/routes/insights.mjs';

// Immich's three capture times (metadata.service.ts, v2.7.5 and v3.1.0):
// localDateTime is the wall-clock time where the photo was taken, written as
// if it were UTC; exifInfo.dateTimeOriginal and fileCreatedAt are the real
// instant. `local` is the wall-clock time and `offsetHours` the photo's UTC
// offset; a photo with no time zone has offset 0 and equal values.
function zonedPhoto(id, local, offsetHours, { city = null, country = null } = {}) {
  const localMs = Date.parse(`${local}Z`);
  const instant = new Date(localMs - offsetHours * 3600_000).toISOString();
  return {
    id,
    type: 'IMAGE',
    isFavorite: false,
    isArchived: false,
    localDateTime: new Date(localMs).toISOString(),
    fileCreatedAt: instant,
    exifInfo: { dateTimeOriginal: instant, city, country },
  };
}

// A photo with no time zone at an exact instant (all three fields equal).
function atInstant(id, instant) {
  return {
    id,
    type: 'IMAGE',
    isFavorite: false,
    isArchived: false,
    localDateTime: instant,
    fileCreatedAt: instant,
    exifInfo: { dateTimeOriginal: instant, city: null, country: null },
  };
}

// 19:30 on New Year's Eve in California: instant 2027-01-01T03:30:00.000Z.
const WEST_EVENING = zonedPhoto('west-evening', '2026-12-31T19:30:00.000', -8, { city: 'Los Angeles' });
const WEST_LATER = zonedPhoto('west-later', '2026-12-31T21:00:00.000', -8, { city: 'Los Angeles' });
// 00:30 on New Year's Day at UTC+9: instant 2025-12-31T15:30:00.000Z.
const EAST_MORNING = zonedPhoto('east-morning', '2026-01-01T00:30:00.000', 9, { city: 'Tokyo' });
// A file with no time zone: both fields carry the same value.
const NO_ZONE = zonedPhoto('no-zone', '2026-06-15T23:30:00.000', 0, { city: 'Paris' });
// New Year's morning in UTC: the same UTC day as the two California
// instants, but a different local day.
const UTC_NEW_YEAR = zonedPhoto('utc-new-year', '2027-01-01T10:00:00.000', 0, { city: 'London' });
const LIBRARY = [WEST_EVENING, WEST_LATER, EAST_MORNING, NO_ZONE, UTC_NEW_YEAR];
const TAG_ID = 'library-tag';

const CONFIG = {
  sweepPageSize: 100,
  maxSweepPages: 100,
  refreshIntervalHours: 24,
  topPeople: 15,
  maxTagCounts: 250,
  statConcurrency: 2,
};

// Nanoseconds since the epoch: Postgres keeps capture times finer than the
// millisecond a query bound (a JavaScript Date) can name.
function fakeNanos(value) {
  const fraction = String(value).match(/\.(\d+)/)?.[1] ?? '';
  return BigInt(Date.parse(value)) * 1_000_000n + BigInt(fraction.padEnd(9, '0').slice(3, 9));
}

// An Immich stand-in that filters the way Immich does: takenAfter and
// takenBefore compare with fileCreatedAt, the instant (server/src/utils/
// database.ts at v2.7.5 and v3.1.0), inclusively, newest first.
class InstantFilteringImmich {
  // `tieOrder(page, a, b, size)` orders photos with equal instants; Immich
  // before 3.1 has no tiebreak, so each page request can order them differently.
  constructor(assets, { gate = null, tieOrder = () => 0 } = {}) {
    this.assets = assets;
    this.gate = gate;
    this.tieOrder = tieOrder;
    this.baseUrl = 'http://immich.test';
    this.apiKey = 'test-key';
    this.metadataCalls = [];
    this.statisticsCalls = [];
  }

  #matching({ takenAfter, takenBefore, city, tagIds, type }) {
    return this.assets.filter((asset) => {
      const instant = fakeNanos(asset.fileCreatedAt);
      if (takenAfter && instant < fakeNanos(takenAfter)) return false;
      if (takenBefore && instant > fakeNanos(takenBefore)) return false;
      if (city !== undefined && asset.exifInfo.city !== city) return false;
      if (type && asset.type !== type) return false;
      if (tagIds && !tagIds.every((id) => id === TAG_ID)) return false;
      return true;
    });
  }

  async searchMetadata(body) {
    this.metadataCalls.push(body);
    if (this.gate) await this.gate;
    const { page = 1, size = 250, withExif = false } = body;
    const all = this.#matching(body)
      .sort((a, b) => {
        const order = fakeNanos(b.fileCreatedAt) - fakeNanos(a.fileCreatedAt);
        return order > 0n ? 1 : order < 0n ? -1 : this.tieOrder(page, a, b, size);
      });
    const start = (page - 1) * size;
    const items = all.slice(start, start + size).map((asset) => {
      if (withExif) return asset;
      const { exifInfo: _exif, ...rest } = asset;
      return rest;
    });
    return { assets: { items, nextPage: start + size < all.length ? String(page + 1) : null } };
  }

  async searchStatistics(body) {
    this.statisticsCalls.push(body);
    return { total: this.#matching(body).length };
  }

  async getPeople() {
    return { people: [], total: 0, hasNextPage: false };
  }

  async listTags() {
    return [{ id: TAG_ID, value: 'Library', parentId: null }];
  }
}

async function withRepo(work) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-insights-local-'));
  const repo = new InsightsRepository(join(dir, 'insights.sqlite'));
  try {
    return await work(repo);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function waitForIdle(collector, timeoutMs = 5000) {
  const start = Date.now();
  while (collector.isRunning()) {
    if (Date.now() - start > timeoutMs) throw new Error('collector did not finish in time');
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}

async function sweep(repo, immich, config = CONFIG) {
  const collector = new InsightsCollector({ repo, immich, config });
  collector.start();
  await waitForIdle(collector);
  assert.equal(collector.status().phase, 'done', collector.status().error);
  return collector;
}

function fakeResponse() {
  const out = { statusCode: null, body: null };
  return {
    out,
    setHeader() {},
    writeHead(statusCode) { out.statusCode = statusCode; },
    end(payload) { out.body = payload ? JSON.parse(payload) : null; },
  };
}

function jsonRequest(method, body) {
  const request = Readable.from([Buffer.from(JSON.stringify(body))]);
  request.method = method;
  request.headers = { 'content-type': 'application/json' };
  return request;
}

function routes({ repo, immich, collector = {}, favoritesTagId = null }) {
  return createInsightsRoutes({
    collector,
    repo,
    immich,
    config: { insights: { statConcurrency: 2, topPeople: 15, favoritesTagId } },
    settingsStore: {},
    requireImmich: () => true,
  });
}

async function openGrid(handler, filters, page = 1, size = 100) {
  const response = fakeResponse();
  await handler(jsonRequest('POST', { filters, page, size }), response, new URL('http://x/api/insights/photos'));
  assert.equal(response.out.statusCode, 200, JSON.stringify(response.out.body));
  return response.out.body;
}

async function openAllPages(handler, filters, size = 100) {
  const items = [];
  let page = 1;
  while (page !== null) {
    const body = await openGrid(handler, filters, page, size);
    items.push(...body.items);
    page = body.nextPage;
  }
  return items;
}

test('an evening west of UTC counts on its local day and year, not the UTC one', () => {
  const mapped = mapAsset(WEST_EVENING);
  assert.equal(WEST_EVENING.exifInfo.dateTimeOriginal, '2027-01-01T03:30:00.000Z');
  assert.equal(mapped.takenAt, '2026-12-31T19:30:00.000Z');
  assert.equal(mapped.day, '2026-12-31');
  assert.equal(mapped.year, 2026);
});

test('a morning east of UTC counts on its local day and year, not the UTC one', () => {
  const mapped = mapAsset(EAST_MORNING);
  assert.equal(EAST_MORNING.exifInfo.dateTimeOriginal, '2025-12-31T15:30:00.000Z');
  assert.equal(mapped.takenAt, '2026-01-01T00:30:00.000Z');
  assert.equal(mapped.day, '2026-01-01');
  assert.equal(mapped.year, 2026);
});

test('a photo whose file has no time zone keeps the day it had', () => {
  assert.equal(NO_ZONE.localDateTime, NO_ZONE.exifInfo.dateTimeOriginal);
  const mapped = mapAsset(NO_ZONE);
  assert.equal(mapped.takenAt, '2026-06-15T23:30:00.000Z');
  assert.equal(mapped.day, '2026-06-15');
  assert.equal(mapped.year, 2026);
});

test('a missing or invalid localDateTime falls back to dateTimeOriginal, then fileCreatedAt', () => {
  for (const localDateTime of [undefined, null]) {
    const mapped = mapAsset({ ...WEST_EVENING, localDateTime });
    assert.equal(mapped.takenAt, '2027-01-01T03:30:00.000Z');
    assert.equal(mapped.day, '2027-01-01');
    assert.equal(mapped.year, 2027);
  }
  for (const localDateTime of ['2026-02-31T19:30:00.000Z', '2026-12-31T24:30:00.000Z', 'not a date', '']) {
    const mapped = mapAsset({ ...WEST_EVENING, localDateTime });
    assert.equal(mapped.takenAt, '2027-01-01T03:30:00.000Z', localDateTime);
    assert.equal(mapped.day, '2027-01-01');
  }

  const fileOnly = mapAsset({
    ...WEST_EVENING,
    localDateTime: 'not a date',
    exifInfo: { ...WEST_EVENING.exifInfo, dateTimeOriginal: '2026-13-01T00:00:00.000Z' },
    fileCreatedAt: '2025-03-04T05:06:07.000Z',
  });
  assert.equal(fileOnly.takenAt, '2025-03-04T05:06:07.000Z');
  assert.equal(fileOnly.day, '2025-03-04');

  const none = mapAsset({ ...WEST_EVENING, localDateTime: 'x', exifInfo: {}, fileCreatedAt: null });
  assert.equal(none.takenAt, null);
  assert.equal(none.day, null);
  assert.equal(none.year, null);

  // The voice paths and the photo grid pick by the same rule.
  assert.equal(pickCaptureTime({ ...WEST_EVENING, localDateTime: 'not a date' }), '2027-01-01T03:30:00.000Z');
  assert.equal(pickCaptureTime(WEST_EVENING), '2026-12-31T19:30:00.000Z');
});

test('localDateTime keeps the fail-closed bounds of the value it replaces', () => {
  assert.throws(() => mapAsset({ ...WEST_EVENING, localDateTime: 20261231 }), /invalid capture timestamp/);
  assert.throws(
    () => mapAsset({ ...WEST_EVENING, localDateTime: '2026-12-31T19:30:00.000Z'.padEnd(5000, 'x') }),
    /oversized or empty capture time/,
  );

  // Every capture time examined is charged to the sweep budget, an invalid
  // one included, so it cannot evade the decoded-byte limit.
  const valid = createInsightsSweepBudget();
  mapAsset(WEST_EVENING, { budget: valid });
  const fellBack = createInsightsSweepBudget();
  mapAsset({ ...WEST_EVENING, localDateTime: 'not a date' }, { budget: fellBack });
  assert.equal(fellBack.status().nestedItems, valid.status().nestedItems + 1);
  assert.ok(fellBack.status().decodedBytes > valid.status().decodedBytes);
});

test('days, years, ordering and records all use local time', async () => {
  await withRepo(async (repo) => {
    const collector = await sweep(repo, new InstantFilteringImmich(LIBRARY));
    const snapshot = collector.snapshot();

    assert.equal(snapshot.dayBasis, INSIGHTS_DAY_BASIS);
    // In UTC the library reads 2025: 1, 2026: 1, 2027: 3.
    assert.deepEqual(snapshot.years, [{ year: 2026, count: 4 }, { year: 2027, count: 1 }]);
    assert.deepEqual(snapshot.superlatives.busiestDay, { day: '2026-12-31', count: 2 });
    assert.equal(snapshot.superlatives.busiestMonth.month, '2026-12');
    assert.equal(snapshot.totals.firstTakenAt, '2026-01-01T00:30:00.000Z');
    assert.equal(snapshot.totals.lastTakenAt, '2027-01-01T10:00:00.000Z');
    assert.equal(snapshot.superlatives.oldest.id, 'east-morning');
    assert.equal(snapshot.superlatives.oldest.day, '2026-01-01');
    assert.deepEqual(repo.distinctDays(), ['2026-01-01', '2026-06-15', '2026-12-31', '2027-01-01']);
    assert.deepEqual(
      repo.timelineDays().map((entry) => [entry.day, entry.count]),
      [['2026-01-01', 1], ['2026-06-15', 1], ['2026-12-31', 2], ['2027-01-01', 1]],
    );
    const year = repo.yearDetail(2026);
    assert.equal(year.count, 4);
    assert.deepEqual(year.months, [{ month: 1, count: 1 }, { month: 6, count: 1 }, { month: 12, count: 2 }]);
    assert.equal(repo.monthDetail(2026, 12).count, 2);
    assert.deepEqual(year.busiestDay, { day: '2026-12-31', count: 2 });

    // Ordering is by local time too: 20:00 on Dec 31 in California comes
    // before 00:30 on Jan 1 in Tokyo, though its instant is later.
    const ordering = new InstantFilteringImmich([
      zonedPhoto('tokyo-first-instant', '2026-01-01T00:30:00.000', 9),
      zonedPhoto('california-first-local', '2025-12-31T20:00:00.000', -8),
    ]);
    await withRepo(async (orderRepo) => {
      const ordered = await sweep(orderRepo, ordering);
      assert.equal(ordered.snapshot().superlatives.oldest.id, 'california-first-local');
      assert.equal(ordered.snapshot().totals.firstTakenAt, '2025-12-31T20:00:00.000Z');
    });
  });
});

test('a card opens a photo grid of exactly its photos, showing the card\'s day', async () => {
  await withRepo(async (repo) => {
    const immich = new InstantFilteringImmich(LIBRARY);
    const collector = await sweep(repo, immich);
    const handler = routes({ repo, immich, collector });
    const { busiestDay } = collector.snapshot().superlatives;

    // Busiest-day card → grid.
    const dayGrid = await openAllPages(handler, { day: busiestDay.day });
    assert.deepEqual(dayGrid.map((item) => item.id).sort(), ['west-evening', 'west-later']);
    assert.equal(dayGrid.length, busiestDay.count);
    for (const item of dayGrid) {
      assert.equal(item.takenAt.slice(0, 10), busiestDay.day);
    }

    // Every timeline day and every year bar opens its own photos.
    for (const entry of repo.timelineDays()) {
      const grid = await openAllPages(handler, { day: entry.day });
      assert.equal(grid.length, entry.count, entry.day);
      assert.ok(grid.every((item) => item.takenAt.slice(0, 10) === entry.day), entry.day);
    }
    for (const { year, count } of collector.snapshot().years) {
      const grid = await openAllPages(handler, { takenAfter: `${year}-01-01`, takenBefore: `${year}-12-31` });
      assert.equal(grid.length, count, String(year));
      assert.ok(grid.every((item) => item.takenAt.startsWith(`${year}-`)), String(year));
    }
    // A range (trip, timeline selection) works the same way.
    const range = await openAllPages(handler, { takenAfter: '2026-12-30', takenBefore: '2026-12-31' });
    assert.deepEqual(range.map((item) => item.id).sort(), ['west-evening', 'west-later']);
  });
});

test('the grid skips pages with no photo on the local day instead of returning them empty', async () => {
  await withRepo(async (repo) => {
    const immich = new InstantFilteringImmich(LIBRARY);
    const handler = routes({ repo, immich });
    // Newest instant first: the UTC New Year photo (local Jan 1) leads the
    // widened Dec 31 window and is dropped.
    const first = await openGrid(handler, { day: '2026-12-31' }, 1, 1);
    assert.deepEqual(first.items.map((item) => item.id), ['west-later']);
    assert.deepEqual(first.nextPage, { o: 2, s: 1000 });
    const second = await openGrid(handler, { day: '2026-12-31' }, first.nextPage, 1);
    assert.deepEqual(second.items.map((item) => item.id), ['west-evening']);
    assert.equal(second.nextPage, null);

    // Immich received the widened instant window, never a date-only value.
    assert.deepEqual(
      [immich.metadataCalls[0].takenAfter, immich.metadataCalls[0].takenBefore],
      ['2026-12-30T10:00:00.000Z', '2027-01-01T13:59:59.999Z'],
    );
  });
});

// `count` photos spread evenly between two wall-clock hours of a local day.
function dayPhotos(prefix, count, day, offsetHours, { from = 0, to = 24, city = null } = {}) {
  const start = Date.parse(`${day}T00:00:00.000Z`) + from * 3600_000;
  return Array.from({ length: count }, (_, i) => {
    const local = new Date(start + Math.floor(((i + 0.5) / count) * (to - from) * 3600_000)).toISOString();
    return zonedPhoto(`${prefix}-${i}`, local.slice(0, -1), offsetHours, { city });
  });
}

// Every grid request of a slice: the photos it returned and the Immich pages
// it read, as [page, size].
async function gridRequests(immich, filters, page = 1) {
  const handler = routes({ repo: null, immich });
  const requests = [];
  while (page !== null) {
    const before = immich.metadataCalls.length;
    const body = await openGrid(handler, filters, page);
    requests.push({
      ids: body.items.map((item) => item.id),
      read: immich.metadataCalls.slice(before).map((call) => [call.page, call.size]),
    });
    page = body.nextPage;
  }
  return requests;
}

const newestFirst = (photos) => [...photos]
  .sort((a, b) => Date.parse(b.fileCreatedAt) - Date.parse(a.fileCreatedAt))
  .map((photo) => photo.id);

test('a day grid next to a busy day reads the neighbour in Immich\'s largest pages', async () => {
  // With all 2,000 neighbours inside the window, two whole pages precede the
  // day's first photo (or follow its last one).
  for (const { offset, neighbour, hours, reads } of [
    { offset: 9, neighbour: '2026-06-16', hours: {}, reads: [2] },
    { offset: 9, neighbour: '2026-06-16', hours: { from: 10, to: 20 }, reads: [3] },
    { offset: -8, neighbour: '2026-06-14', hours: {}, reads: [1, 2] },
    { offset: -8, neighbour: '2026-06-14', hours: { from: 10, to: 20 }, reads: [1, 3] },
  ]) {
    const label = `UTC${offset} ${JSON.stringify(hours)}`;
    const own = dayPhotos('own', 50, '2026-06-15', offset);
    const immich = new InstantFilteringImmich([...own, ...dayPhotos('neighbour', 2000, neighbour, offset, hours)]);
    const requests = await gridRequests(immich, { day: '2026-06-15' });
    assert.deepEqual(requests.map((request) => request.read.length), reads, label);
    assert.ok(immich.metadataCalls.every((call) => call.size === 1000), label);
    assert.deepEqual(requests.flatMap((request) => request.ids), newestFirst(own), label);

    // The coverage line under the title resolves the same day beside it.
    immich.metadataCalls.length = 0;
    const resolved = await resolveSliceAssetIds({ immich, rawFilters: { day: '2026-06-15' }, max: 5000 });
    assert.equal(resolved.assetIds.length, 50, label);
    assert.ok(immich.metadataCalls.length <= 3, label);
  }
});

test('a day grid hands out a large page in parts, each photo once and newest instant first', async () => {
  // Photos of the day from two zones, so their instants interleave with both
  // neighbouring days.
  const own = [...dayPhotos('tokyo', 160, '2026-06-15', 9), ...dayPhotos('california', 90, '2026-06-15', -8)];
  const immich = new InstantFilteringImmich([
    ...own,
    ...dayPhotos('next', 70, '2026-06-16', 9),
    ...dayPhotos('previous', 70, '2026-06-14', -8),
  ]);
  const requests = await gridRequests(immich, { day: '2026-06-15' });
  assert.deepEqual(requests.map((request) => request.ids.length), [100, 100, 50]);
  assert.deepEqual(requests.map((request) => request.read), [[[1, 1000]], [[1, 1000]], [[1, 1000]]]);
  assert.deepEqual(requests.flatMap((request) => request.ids), newestFirst(own));

  // A tab opened before the upgrade still holds a page number, counted in
  // grid-sized pages.
  const { wide } = localDayInstantWindow('2026-06-15', '2026-06-15');
  const inWindow = immich.assets.filter((photo) => photo.fileCreatedAt >= wide.takenAfter && photo.fileCreatedAt <= wide.takenBefore);
  const ownIds = new Set(own.map((photo) => photo.id));
  const resumed = await gridRequests(immich, { day: '2026-06-15' }, 2);
  assert.deepEqual(
    resumed.flatMap((request) => request.ids),
    newestFirst(inWindow).slice(100).filter((id) => ownIds.has(id)),
  );
});

test('a range grid without version information reads grid-sized pages', async () => {
  const own = dayPhotos('own', 250, '2026-06-30', 9);
  const immich = new InstantFilteringImmich([...own, ...dayPhotos('next', 400, '2026-07-01', 9, { from: 10, to: 20 })]);
  const requests = await gridRequests(immich, { takenAfter: '2026-06-01', takenBefore: '2026-06-30' });
  assert.deepEqual(requests.map((request) => request.read), [
    [[1, 100], [2, 100], [3, 100], [4, 100], [5, 100]], // July 1 fills the first four
    [[6, 100]],
    [[7, 100]],
  ]);
  assert.deepEqual(requests.flatMap((request) => request.ids), newestFirst(own));
});

function rangeImmich(assets, version) {
  const immich = new InstantFilteringImmich(assets, { tieOrder: (_page, a, b) => a.id.localeCompare(b.id) });
  immich.versionCalls = [];
  immich.requestJson = async (path) => {
    immich.versionCalls.push(path);
    if (version instanceof Error) throw version;
    return version;
  };
  return immich;
}

const JUNE = { takenAfter: '2026-06-01', takenBefore: '2026-06-30' };

// Compare the complete ordered ID list and every page boundary, including
// an empty final page. Stable 3.4 orders ties by ID too, but reads in 100s.
async function compareRangeGrids(assets, filters, { cursor = 1, minor = 0, removeAfterFirst } = {}) {
  const ordinary = rangeImmich(assets, { major: 3, minor: 4, patch: 3 });
  const current = rangeImmich(assets, { major: 4, minor, patch: 0 });
  const read = async (immich) => {
    const handler = routes({ repo: null, immich });
    const pages = [];
    let page = cursor;
    while (page !== null) {
      assert.ok(pages.length <= assets.length, 'grid did not end');
      const body = await openGrid(handler, filters, page);
      pages.push({ ids: body.items.map((photo) => photo.id), page: body.page, next: body.nextPage });
      if (pages.length === 1 && removeAfterFirst) {
        immich.assets = immich.assets.filter((photo) => photo.id !== removeAfterFirst);
      }
      page = body.nextPage;
    }
    return pages;
  };
  const pages = await read(current);
  assert.deepEqual(pages, await read(ordinary));
  return { ordinary, current, pages, ids: pages.flatMap((page) => page.ids) };
}

test('Immich 4 opens a UTC+9 month or trip beside 2,000 photos in two or three searches', async () => {
  const own = dayPhotos('own', 250, '2026-06-30', 9);
  for (const [filters, minor, hours, before, after] of [
    [JUNE, 0, {}, 20, 2],
    [{ ...JUNE, takenAfter: '2026-06-27' }, 1, { from: 10, to: 20 }, 21, 3],
  ]) {
    const adjacent = dayPhotos('next', 2000, '2026-07-01', 9, hours);
    const { ordinary, current, pages, ids } = await compareRangeGrids([...own, ...adjacent], filters, { minor });
    assert.deepEqual(ids, newestFirst(own));
    assert.deepEqual(current.versionCalls, ['/server/version']);
    assert.deepEqual(pages[0].next, { o: before * 100, s: 100 });
    assert.equal(ordinary.metadataCalls.length - (pages.length - 1), before);
    assert.deepEqual(current.metadataCalls.slice(0, after).map(({ page, size }) => [page, size]),
      Array.from({ length: after }, (_, i) => [i + 1, 1000]));
    assert.deepEqual(current.metadataCalls.slice(after), ordinary.metadataCalls.slice(before));
  }
});

test('range openings preserve ties across 100 and 1,000, mixed local days, and city boundaries', async () => {
  const city = 'Kyoto';
  const cities = ['Nara', city, 'Osaka'];
  // Three photos at the same instant, one already on July 1.
  const tied = [
    zonedPhoto('tie-b', '2026-06-30T15:30:00', 0, { city }),
    zonedPhoto('tie-c', '2026-07-01T00:30:00', 9, { city }),
    zonedPhoto('tie-a', '2026-06-30T07:30:00', -8, { city }),
  ];
  const next = dayPhotos('next', 999, '2026-07-01', 9, { from: 1, to: 10, city });
  const west = zonedPhoto('west', '2026-06-30T07:15:00', -8, { city });
  const last = dayPhotos('last', 107, '2026-06-29', 9, { city: 'Osaka' });
  const empty = dayPhotos('empty', 2, '2026-07-01', 9, { city: 'Nara' });
  for (const count of [99, 999]) {
    // With 999 out-of-range photos the tie straddles the first 1,000.
    // With 99 it straddles the first 100. The next city starts at zero.
    const assets = [...empty, ...next.slice(0, count), ...tied, west, ...last];
    const { current, ids, pages } = await compareRangeGrids(assets, { ...JUNE, cities });
    assert.deepEqual(pages[0], { ids: ['tie-a'], page: { ci: 1, o: 0 }, next: { ci: 1, o: count + 1, s: 100 } });
    assert.deepEqual(ids, ['tie-a', 'tie-b', 'west', ...newestFirst(last)]);
    assert.deepEqual(current.versionCalls, ['/server/version']);
    assert.deepEqual(current.metadataCalls.slice(0, 2).map(({ city, size }) => [city, size]), [['Nara', 1000], ['Kyoto', 1000]]);
    assert.ok(current.metadataCalls.slice(2).every((call) => call.size === 100));
  }
});

test('the last matching range page keeps its cursor when only neighbouring photos follow', async () => {
  const own = dayPhotos('own', 100, '2026-06-01', 0, { from: 10 });
  const previous = zonedPhoto('previous', '2026-05-31T23:30:00', -8);
  const { pages } = await compareRangeGrids([...own, previous], JUNE);
  assert.deepEqual(pages[0].next, { o: 100, s: 100 });
  assert.deepEqual(pages[1], { ids: [], page: { o: 100 }, next: null });
});

test('a deletion in the unread part of a range opening still leaves the next photo visible', async () => {
  const shown = dayPhotos('shown', 100, '2026-06-30', 0, { from: 12, to: 20 });
  const between = zonedPhoto('between', '2026-07-01T01:00:00', 14);
  const last = zonedPhoto('last', '2026-06-30T10:00:00', 0);
  const { ids, pages } = await compareRangeGrids([...shown, between, last], JUNE, { removeAfterFirst: 'between' });
  assert.deepEqual(pages[0].next, { o: 100, s: 100 });
  assert.deepEqual(ids, [...newestFirst(shown), 'last']);
});

test('old range cursors resume at their original offsets without a version check', async () => {
  const own = dayPhotos('own', 255, '2026-06-30', 9, { city: 'Kyoto' });
  const cities = ['Nara', 'Kyoto'];
  for (const [filters, cursor, offset] of [
    [JUNE, 2, 100],
    [JUNE, { o: 123, s: 100 }, 123],
    [{ ...JUNE, cities }, { ci: 1, p: 2 }, 100],
    [{ ...JUNE, cities }, { ci: 1, o: 0 }, 0],
    [{ ...JUNE, cities }, { ci: 1, o: 200, s: 100 }, 200],
  ]) {
    const { current, ids } = await compareRangeGrids(own, filters, { cursor });
    assert.deepEqual(ids, newestFirst(own).slice(offset));
    assert.deepEqual(current.versionCalls, []);
    assert.ok(current.metadataCalls.every((call) => call.size === 100));
  }
});

test('only stable Immich 4 and ordinary multi-day grid openings can switch sizes', async () => {
  for (const version of [
    { major: 2, minor: 7, patch: 5 }, { major: 3, minor: 4, patch: 3 }, { major: 5, minor: 0, patch: 0 },
    { major: 4, minor: 0, patch: 0, prerelease: 1 }, { major: 4 }, null, new Error('unavailable'),
  ]) {
    const immich = rangeImmich(LIBRARY, version);
    const requests = await gridRequests(immich, JUNE);
    assert.deepEqual(requests, [{ ids: ['no-zone'], read: [[1, 100]] }]);
    assert.deepEqual(immich.versionCalls, ['/server/version']);
  }
  const immich = rangeImmich(LIBRARY, { major: 4, minor: 0, patch: 1 });
  const handler = routes({ repo: null, immich });
  await openGrid(handler, JUNE, 1, 50);
  await openGrid(handler, { day: '2026-06-15' });
  await openGrid(handler, { takenBefore: JUNE.takenBefore });
  await openGrid(handler, { city: 'Paris' });
  await resolveSliceAssetIds({ immich, rawFilters: { ...JUNE, cities: ['Paris'] } });
  assert.deepEqual(immich.versionCalls, []);
  assert.deepEqual(immich.metadataCalls.map(({ size }) => size), [50, 1000, 100, 100, 1000]);
});

test('a short or nonconsecutive batch retries at the same offset, and broken paging still fails', async () => {
  const adjacent = dayPhotos('next', 1000, '2026-07-01', 9, { from: 1, to: 10 });
  for (const [items, nextPage] of [[[NO_ZONE], 3], [adjacent, 4], [[...adjacent, NO_ZONE], null]]) {
    const immich = rangeImmich([...adjacent, NO_ZONE], { major: 4, minor: 0, patch: 1 });
    const search = immich.searchMetadata.bind(immich);
    immich.searchMetadata = async (body) => {
      const result = await search(body);
      return body.size === 1000 && body.page === 2 ? { assets: { items, nextPage } } : result;
    };
    assert.deepEqual(await gridRequests(immich, JUNE), [{ ids: ['no-zone'], read: [[1, 1000], [2, 1000], [11, 100]] }]);
  }
  const immich = rangeImmich([], { major: 4, minor: 0, patch: 1 });
  immich.searchMetadata = async () => ({ assets: { items: [], nextPage: 1 } });
  await assert.rejects(openGrid(routes({ repo: null, immich }), JUNE), /non-progressing next page/);
});

test('the version probe leaves all 1,000 metadata pages available to an older Immich', async () => {
  const immich = rangeImmich([], { major: 3, minor: 4, patch: 3 });
  immich.searchMetadata = async ({ page }) => ({
    assets: page === 1000 ? { items: [NO_ZONE], nextPage: null } : { items: [], nextPage: page + 1 },
  });
  const result = await openGrid(routes({ repo: null, immich }), JUNE);
  assert.deepEqual(result.items.map((item) => item.id), ['no-zone']);
});

test('a grid with no confirmed tie-break keeps its page size, so equal capture times are not lost', async () => {
  const range = { takenAfter: '2026-06-01', takenBefore: '2026-06-30' };
  const idOrder = (a, b) => (a.id < b.id ? -1 : 1);
  const open = async (assets) => {
    const immich = new InstantFilteringImmich(assets, {
      tieOrder: (_page, a, b, size) => (size === 1000 ? -idOrder(a, b) : idOrder(a, b)),
    });
    return (await gridRequests(immich, range)).flatMap((request) => request.ids);
  };

  // The pair straddles the end of the first 100 photos handed out of a large
  // page (99 before it), or the end of that page (898 before it).
  const pair = ['pair-a', 'pair-b'].map((id) => zonedPhoto(id, '2026-06-30T01:00:00.000', 9));
  for (const before of [99, 898]) {
    const own = [...dayPhotos('own', before, '2026-06-30', 9, { from: 2, to: 20 }), ...pair];
    const shown = await open([...own, ...dayPhotos('next', 101, '2026-07-01', 9, { to: 20 })]);
    assert.deepEqual(shown.toSorted(), own.map((photo) => photo.id).toSorted(), `${before} before the pair`);
  }

  // The pair straddles the end of a page that holds only July 1: one photo is
  // on July 1 where it was taken, the other still on June 30.
  const mixed = [
    zonedPhoto('mixed-a', '2026-07-01T00:30:00.000', 9),
    zonedPhoto('mixed-b', '2026-06-30T15:30:00.000', 0),
  ];
  const next = dayPhotos('next', 99, '2026-07-01', 9, { from: 1, to: 15 });
  assert.deepEqual(await open([...next, ...mixed]), ['mixed-b']);
  // The same with 900 photos of June, taken far enough west, before them.
  const west = dayPhotos('west', 900, '2026-06-30', -11, { from: 20, to: 23 });
  assert.deepEqual((await open([...west, ...next, ...mixed])).toSorted(), [...west.map((photo) => photo.id), 'mixed-b'].toSorted());
});

test('a malformed cursor starts the grid over', async () => {
  const own = dayPhotos('own', 3, '2026-06-15', 9, { city: 'Kyoto' });
  const immich = new InstantFilteringImmich(own);
  const handler = routes({ repo: null, immich });
  const broken = { toString: 1 };
  for (const filters of [{ day: '2026-06-15' }, { day: '2026-06-15', cities: ['Kyoto'] }]) {
    for (const cursor of [broken, { o: broken }, { o: 0, s: broken }, { ci: broken, o: broken }, { p: broken }, { o: null }, { o: [] }, 'x', -4]) {
      const body = await openGrid(handler, filters, cursor);
      assert.deepEqual(body.items.map((item) => item.id), newestFirst(own), JSON.stringify({ filters, cursor }));
    }
  }
});

test('a tab opened before the upgrade does not lose one of two equal capture times', async () => {
  // It showed 99 photos and pair-a, in Immich's order for pages of 100.
  const pair = ['pair-a', 'pair-b'].map((id) => zonedPhoto(id, '2026-06-15T01:00:00.000', 9, { city: 'Kyoto' }));
  const immich = new InstantFilteringImmich(
    [...dayPhotos('own', 99, '2026-06-15', 9, { from: 2, to: 20, city: 'Kyoto' }), ...pair],
    { tieOrder: (_page, a, b, size) => (a.id < b.id ? -1 : 1) * (size === 1000 ? -1 : 1) },
  );
  for (const [filters, cursor] of [[{ day: '2026-06-15' }, 2], [{ day: '2026-06-15', cities: ['Kyoto'] }, { ci: 0, p: 2 }]]) {
    const requests = await gridRequests(immich, filters, cursor);
    assert.deepEqual(requests.flatMap((request) => request.ids), ['pair-b'], JSON.stringify(cursor));
  }
});

test('a photo deleted behind the last one shown does not hide the next one', async () => {
  const last = zonedPhoto('last', '2026-06-15T10:00:00.000', 0, { city: 'Kyoto' });
  const between = zonedPhoto('between', '2026-06-16T01:00:00.000', 14, { city: 'Kyoto' }); // 11:00 UTC on the 15th
  const shown = dayPhotos('shown', 100, '2026-06-15', 0, { from: 12, to: 20, city: 'Kyoto' });
  // 899 more of the neighbour's photos put the last one on the next large page.
  const many = Array.from({ length: 899 }, (_, i) => ({ ...between, id: `between-${i}` }));
  for (const filters of [{ day: '2026-06-15' }, { day: '2026-06-15', cities: ['Kyoto', 'Osaka'] }]) {
    for (const neighbours of [[between], [between, ...many]]) {
      const immich = new InstantFilteringImmich([...shown, ...neighbours, last]);
      const handler = routes({ repo: null, immich });
      const first = await openGrid(handler, filters);
      assert.equal(first.items.length, 100);
      immich.assets = immich.assets.filter((photo) => photo !== between);
      const second = await openGrid(handler, filters, first.nextPage);
      assert.deepEqual(second.items.map((item) => item.id), ['last'], `${JSON.stringify(filters)} ${neighbours.length}`);
    }
  }
});

test('no cursor makes a grid ask Immich for a page beyond the limit', async () => {
  for (const filters of [
    { day: '2026-06-15' },
    { takenAfter: '2026-06-01', takenBefore: '2026-06-30' },
    { takenAfter: '2026-06-01', takenBefore: '2026-06-30', cities: ['Kyoto'] },
  ]) {
    for (const cursor of [{ o: 10_000_000 }, { o: 10_000_000, s: 1000 }, { o: Number.MAX_SAFE_INTEGER, s: 1 }, { p: 10_001 }]) {
      const immich = new InstantFilteringImmich([]);
      await openGrid(routes({ repo: null, immich }), filters, cursor);
      const [{ page }] = immich.metadataCalls;
      assert.ok(page <= 10_000, `${JSON.stringify({ filters, cursor })} asked for page ${page}`);
    }
  }
});

test('a cursor with an unknown page size reads in the size the grid starts with', async () => {
  const own = dayPhotos('own', 1, '2026-06-15', 0, { from: 10, to: 11 });
  const next = dayPhotos('next', 1500, '2026-06-16', 0, { from: 1, to: 9 });
  for (const s of [0, -5, 1, 37, '1foo', '100foo', [], null]) {
    const immich = new InstantFilteringImmich([...own, ...next]);
    const [first] = await gridRequests(immich, { day: '2026-06-15' }, { o: 0, s });
    assert.deepEqual(first.ids, ['own-0'], JSON.stringify(s));
    assert.deepEqual(first.read, [[1, 1000], [2, 1000]], JSON.stringify(s));
  }
});

test('a grid ends when Immich returns more photos than asked for on its last page', async () => {
  const own = dayPhotos('own', 250, '2026-06-30', 0, { from: 1, to: 9 });
  for (const filters of [{ takenAfter: '2026-06-01', takenBefore: '2026-06-30' }, { day: '2026-06-30' }]) {
    const immich = new InstantFilteringImmich([]);
    immich.searchMetadata = async ({ page }) => ({ assets: { items: page === 1 ? own : [], nextPage: null } });
    const handler = routes({ repo: null, immich });
    const shown = [];
    let page = 1;
    for (let request = 0; page !== null; request += 1) {
      assert.ok(request < 5, `${JSON.stringify(filters)} does not end`);
      const body = await openGrid(handler, filters, page);
      shown.push(...body.items.map((item) => item.id));
      page = body.nextPage;
    }
    assert.deepEqual(shown, own.map((photo) => photo.id), JSON.stringify(filters));
  }
});

test('a multi-city day grid reads past a busy neighbour in each city', async () => {
  const own = ['Kyoto', 'Osaka'].map((city) => dayPhotos(`own-${city}`, 120, '2026-06-15', 9, { city }));
  const immich = new InstantFilteringImmich([
    ...own.flat(),
    ...dayPhotos('next', 1500, '2026-06-16', 9, { city: 'Kyoto', from: 10, to: 20 }),
  ]);
  const requests = await gridRequests(immich, { cities: ['Kyoto', 'Nara', 'Osaka'], day: '2026-06-15' });
  assert.deepEqual(requests.flatMap((request) => request.ids), own.flatMap(newestFirst));
  assert.deepEqual(immich.metadataCalls.map((call) => [call.city, call.page, call.size]), [
    ['Kyoto', 1, 1000], ['Kyoto', 2, 1000], // 100 photos
    ['Kyoto', 2, 1000], // the other 20
    ['Nara', 1, 1000], ['Osaka', 1, 1000],
    ['Osaka', 1, 1000],
  ]);
  // The cursor of a tab opened before the upgrade: city 2, second page of 100.
  const resumed = await gridRequests(immich, { cities: ['Kyoto', 'Nara', 'Osaka'], day: '2026-06-15' }, { ci: 2, p: 2 });
  assert.deepEqual(resumed.map((request) => request.ids), [newestFirst(own[1]).slice(100)]);
});

test('Send to Enrich and multi-city slices keep only the local days', async () => {
  const immich = new InstantFilteringImmich(LIBRARY);
  const resolved = await resolveSliceAssetIds({ immich, rawFilters: { day: '2026-12-31' } });
  assert.deepEqual(resolved.assetIds, ['west-later', 'west-evening']);
  assert.equal(resolved.scannedImages, 2);

  const filters = normalizeSliceFilters({ cities: ['London', 'Los Angeles'], day: '2026-12-31' });
  let result = await searchCitiesPage({ immich, filters, cursor: undefined, size: 1 });
  // London's only photo is local Jan 1: skipped inline to Los Angeles.
  assert.deepEqual(result.items.map((item) => item.id), ['west-later']);
  assert.deepEqual(result.nextPage, { ci: 1, o: 1, s: 1000 });
  result = await searchCitiesPage({ immich, filters, cursor: result.nextPage, size: 1 });
  assert.deepEqual(result.items.map((item) => item.id), ['west-evening']);
  assert.equal(result.nextPage, null);
  assert.ok(immich.metadataCalls.every((call) => call.cities === undefined));
});

// Distinct instants in the order Immich returns them, newest first.
function slicePhotos(count) {
  const noon = Date.parse('2026-06-15T12:00:00Z');
  return Array.from({ length: count }, (_, i) => atInstant(`photo-${i}`, new Date(noon - i * 1000).toISOString()));
}

test('multi-city resolution keeps the same page size across cities and at the cap', async () => {
  const photos = slicePhotos(1003);
  photos.forEach((photo, i) => { photo.exifInfo.city = i < 2 ? 'Paris' : 'Lyon'; });
  // Two videos in Lyon put the 1,000th photo at the end of its first page.
  photos[2].type = 'VIDEO';
  photos[3].type = 'VIDEO';
  const immich = new InstantFilteringImmich(photos);
  const result = await resolveSliceAssetIds({ immich, rawFilters: { cities: ['Paris', 'Lyon'] } });
  assert.deepEqual(result.assetIds, photos.filter((p) => p.type === 'IMAGE').slice(0, 1000).map((p) => p.id));
  assert.equal(result.truncated, true);
  assert.deepEqual(immich.metadataCalls.map(({ city, page, size }) => [city, page, size]), [
    ['Paris', 1, 1000], ['Lyon', 1, 1000], ['Lyon', 2, 1000],
  ]);
});

test('a video beyond the cap does not prove truncation, but a later photo does', async () => {
  const photos = slicePhotos(1002);
  photos[1000].type = 'VIDEO';
  for (const count of [1001, 1002]) {
    const immich = new InstantFilteringImmich(photos.slice(0, count));
    const result = await resolveSliceAssetIds({ immich, rawFilters: { personIds: ['p1'] } });
    assert.deepEqual(result.assetIds, photos.slice(0, 1000).map((p) => p.id));
    assert.equal(result.truncated, count === 1002);
    assert.deepEqual(immich.metadataCalls.map(({ page, size }) => [page, size]), [[1, 1000], [2, 1000]]);
  }
});

test('a dated slice ignores overflow outside the local day', async () => {
  const photos = slicePhotos(1000);
  const previousDay = zonedPhoto('previous', '2026-06-14T23:30:00', -8);
  const immich = new InstantFilteringImmich([...photos, previousDay]);
  const result = await resolveSliceAssetIds({ immich, rawFilters: { day: '2026-06-15' } });
  assert.deepEqual(result.assetIds, photos.map((p) => p.id));
  assert.equal(result.truncated, false);
  assert.equal(immich.metadataCalls.length, 2);
});

test('an undated slice still refuses a genuine repeat on the overflow page', async () => {
  const photos = slicePhotos(1001);
  photos[1000] = photos[999];
  const immich = new InstantFilteringImmich(photos);
  await assert.rejects(
    resolveSliceAssetIds({ immich, rawFilters: { personIds: ['p1'] } }),
    /repeated asset entries/,
  );
  assert.deepEqual(immich.metadataCalls.map(({ page, size }) => [page, size]), [[1, 1000], [2, 1000]]);
});

test('Send to Enrich refuses a read in which Immich repeated a photo, rather than retiring the job', async () => {
  // Two photos at the same instant on June 15, one already enriched, and
  // 999 photos early on June 16. The widened June 15 window puts the 999
  // first and the tie across the 1,000-photo page boundary; Immich before
  // 3.1 can order the tie differently on page 2 and return tie-a twice.
  // Counted as read, tie-b would never be seen and the queued job would
  // retire as fully covered.
  const nextDay = Array.from({ length: 999 }, (_, index) => atInstant(
    `next-day-${index}`,
    new Date(Date.parse('2026-06-16T00:00:00.000Z') + index * 1000).toISOString(),
  ));
  const library = [atInstant('tie-a', '2026-06-15T12:00:00.000Z'), atInstant('tie-b', '2026-06-15T12:00:00.000Z'), ...nextDay];
  const immich = new InstantFilteringImmich(library, {
    tieOrder: (page, a, b) => (page === 1 ? 1 : -1) * a.id.localeCompare(b.id),
  });
  const filterNeedsWork = async (ids) => ({
    needy: new Set(ids.filter((id) => id !== 'tie-a')),
    successful: new Set(ids.filter((id) => id === 'tie-a')),
    failureLimited: new Set(),
  });
  await assert.rejects(
    resolveSliceAssetIds({ immich, rawFilters: { day: '2026-06-15' }, filterNeedsWork }),
    /repeated asset entries/,
  );
  // With a stable order both are read, and tie-b is resolved.
  const stable = await resolveSliceAssetIds({ immich: new InstantFilteringImmich(library), rawFilters: { day: '2026-06-15' }, filterNeedsWork });
  assert.deepEqual(stable.assetIds, ['tie-b']);
  assert.deepEqual(stable.coveredAssetIds, ['tie-a']);
});

test('slice filters keep calendar days as local days and normalize to themselves', () => {
  const day = normalizeSliceFilters({ day: '2026-12-31', personIds: ['p1'] });
  assert.deepEqual(day, { personIds: ['p1'], takenAfter: '2026-12-31', takenBefore: '2026-12-31' });
  // The Enrich queue stores the normalized filters and normalizes them again.
  assert.deepEqual(normalizeSliceFilters(day), day);
  const range = normalizeSliceFilters({ takenAfter: '2026-01-01', takenBefore: '2026-12-31' });
  assert.deepEqual(normalizeSliceFilters(range), range);
  // A full timestamp is an instant and stays one, including slices queued
  // before this change.
  assert.deepEqual(
    normalizeSliceFilters({ takenAfter: '2026-12-31T00:00:00.000Z', takenBefore: '2026-12-31T23:59:59.999Z' }),
    { takenAfter: '2026-12-31T00:00:00.000Z', takenBefore: '2026-12-31T23:59:59.999Z' },
  );
  // A date bound that was supplied but cannot be honored rejects the whole
  // slice; dropping it would widen the slice to every date.
  for (const raw of [
    { day: '2026-02-31' },
    { day: '2026-13-01', type: 'IMAGE' },
    { day: 'yesterday', personIds: ['p1'] },
    { takenAfter: '2026-02-31' },
    { takenAfter: '2026-02-31', takenBefore: '2026-03-05', personIds: ['p1'] },
    { takenAfter: '2026-01-01', takenBefore: '2026-04-31', tagIds: ['t1'] },
    { takenBefore: 'not a date', personIds: ['p1'] },
  ]) {
    assert.equal(normalizeSliceFilters(raw), null, JSON.stringify(raw));
  }
  // An absent or empty bound is simply not a bound.
  assert.deepEqual(normalizeSliceFilters({ day: '', takenAfter: null, personIds: ['p1'] }), { personIds: ['p1'] });
});

test('a grid or Send to Enrich slice with an impossible date is refused, not widened', async () => {
  const immich = new InstantFilteringImmich(LIBRARY);
  const handler = routes({ repo: null, immich });
  const response = fakeResponse();
  await handler(
    jsonRequest('POST', { filters: { day: '2026-13-01', type: 'IMAGE' }, page: 1, size: 100 }),
    response,
    new URL('http://x/api/insights/photos'),
  );
  assert.equal(response.out.statusCode, 400);
  assert.equal(response.out.body.error.code, 'invalid_slice');
  assert.equal(
    await resolveSliceAssetIds({ immich, rawFilters: { takenAfter: '2026-02-31', takenBefore: '2026-03-05', type: 'IMAGE' } }),
    null,
  );
  assert.equal(immich.metadataCalls.length, 0);
});

test('local-day windows cover every UTC offset', () => {
  assert.deepEqual(localDayInstantWindow('2026-12-31', '2026-12-31'), {
    wide: { takenAfter: '2026-12-30T10:00:00.000Z', takenBefore: '2027-01-01T13:59:59.999Z' },
    core: null,
  });
  assert.deepEqual(localDayInstantWindow('2026-01-01', '2026-12-31'), {
    wide: { takenAfter: '2025-12-31T10:00:00.000Z', takenBefore: '2027-01-01T13:59:59.999Z' },
    core: { takenAfter: '2026-01-01T14:00:00.000Z', takenBefore: '2026-12-31T09:59:59.999Z' },
  });
  // UTC+14 and UTC-12 at the extremes of one local day.
  for (const [local, offset] of [['2026-12-31T00:00:00.000', 14], ['2026-12-31T23:59:59.999', -12]]) {
    const photo = zonedPhoto('edge', local, offset);
    const { wide } = localDayInstantWindow('2026-12-31', '2026-12-31');
    const instant = Date.parse(photo.fileCreatedAt);
    assert.ok(instant >= Date.parse(wide.takenAfter) && instant <= Date.parse(wide.takenBefore), local);
  }
});

test('tag lens and favorites-tag year counts match the local-year grid they open', async () => {
  await withRepo(async (repo) => {
    const immich = new InstantFilteringImmich(LIBRARY);
    const collector = await sweep(repo, immich);
    const handler = routes({ repo, immich, collector, favoritesTagId: TAG_ID });

    const lensResponse = fakeResponse();
    const lensUrl = new URL('http://x/api/insights/lens');
    lensUrl.searchParams.set('type', 'tag');
    lensUrl.searchParams.set('id', TAG_ID);
    await handler({ method: 'GET' }, lensResponse, lensUrl);
    assert.equal(lensResponse.out.statusCode, 200, JSON.stringify(lensResponse.out.body));
    // By instant the tag would read 2026: 1, 2027: 3 (and 2025: 1).
    assert.deepEqual(lensResponse.out.body.years, [{ year: 2026, count: 4 }, { year: 2027, count: 1 }]);
    for (const { year, count } of lensResponse.out.body.years) {
      const grid = await openAllPages(handler, { tagIds: [TAG_ID], takenAfter: `${year}-01-01`, takenBefore: `${year}-12-31` });
      assert.equal(grid.length, count, String(year));
    }

    const yearResponse = fakeResponse();
    await handler({ method: 'GET' }, yearResponse, new URL('http://x/api/insights/year/2026'));
    assert.equal(yearResponse.out.statusCode, 200, JSON.stringify(yearResponse.out.body));
    assert.equal(yearResponse.out.body.favorites, 4);
    assert.equal(yearResponse.out.body.count, 4);

    // The core of each year is one statistics call; only the New Year edges
    // are listed photo by photo.
    assert.ok(immich.statisticsCalls.some((call) => call.takenAfter === '2026-01-01T14:00:00.000Z'
      && call.takenBefore === '2026-12-31T09:59:59.999Z'));
  });
});

test('a photo with an unusable localDateTime falls back to the same day in the card and the grid', async () => {
  await withRepo(async (repo) => {
    // The sweep reads EXIF and falls back to dateTimeOriginal; the grid reads
    // without EXIF and falls back to fileCreatedAt. Immich writes both from
    // the same instant (metadata.service.ts), so both land on its UTC day.
    const broken = { ...WEST_EVENING, id: 'broken-local', localDateTime: '2026-12-31T24:30:00Z' };
    const immich = new InstantFilteringImmich([broken, WEST_LATER]);
    const collector = await sweep(repo, immich);
    assert.deepEqual(
      repo.timelineDays().map((entry) => [entry.day, entry.count]),
      [['2026-12-31', 1], ['2027-01-01', 1]],
    );
    const handler = routes({ repo, immich, collector });
    const sweepCalls = immich.metadataCalls.length;
    assert.deepEqual((await openAllPages(handler, { day: '2027-01-01' })).map((item) => item.id), ['broken-local']);
    assert.deepEqual((await openAllPages(handler, { day: '2026-12-31' })).map((item) => item.id), ['west-later']);
    assert.ok(immich.metadataCalls.slice(sweepCalls).every((call) => call.withExif === false));
  });
});

test('a local-day count has no gap and no overlap where its core meets its edges', async () => {
  // Photos with no time zone (equal fields) right at the seams of 2026's
  // core, 2026-01-01T14:00:00.000Z to 2026-12-31T09:59:59.999Z. Immich's
  // inclusive bounds count the two on the seams in the core and in an edge;
  // the one half a millisecond before the core fits between a bound that
  // stops 1 ms short of the core and the core itself.
  const library = [
    atInstant('before-core', '2026-01-01T13:59:59.999500Z'),
    atInstant('core-start', '2026-01-01T14:00:00.000Z'),
    atInstant('core-end', '2026-12-31T09:59:59.999Z'),
  ];
  const immich = new InstantFilteringImmich(library);
  const count = await countLocalDays({ immich, filters: { tagIds: [TAG_ID] }, fromDay: '2026-01-01', toDay: '2026-12-31' });
  assert.equal(count, 3);
  const handler = routes({ repo: null, immich });
  const grid = await openAllPages(handler, { tagIds: [TAG_ID], takenAfter: '2026-01-01', takenBefore: '2026-12-31' });
  assert.deepEqual(grid.map((item) => item.id).sort(), ['before-core', 'core-end', 'core-start']);
});

test('a snapshot that counted days in UTC is rebuilt at the next staleness check', async () => {
  await withRepo(async (repo) => {
    const yearCounts = (snapshot) => snapshot.years.map(({ year, count }) => [year, count]);
    const current = (await sweep(repo, new InstantFilteringImmich(LIBRARY))).snapshot();
    assert.deepEqual(yearCounts(current), [[2026, 4], [2027, 1]]);

    // A fresh snapshot in local time is left alone.
    const idle = new InsightsCollector({ repo, immich: new InstantFilteringImmich(LIBRARY), config: CONFIG });
    idle.checkStaleness();
    assert.equal(idle.isRunning(), false);

    // A generation published before the change: it read the instant
    // (dateTimeOriginal first), so its rows and snapshot count UTC days, and
    // its snapshot has no dayBasis.
    const asReadBefore = LIBRARY.map((asset) => ({ ...asset, localDateTime: asset.exifInfo.dateTimeOriginal }));
    const { dayBasis: _dayBasis, ...legacy } = (await sweep(repo, new InstantFilteringImmich(asReadBefore))).snapshot();
    repo.setMeta('snapshot', { ...legacy, generatedAt: new Date().toISOString() });
    assert.deepEqual(yearCounts(legacy), [[2025, 1], [2026, 1], [2027, 3]]);

    // It is rebuilt although it is fresh, and stays live until the rebuilt
    // generation publishes.
    let release;
    const gate = new Promise((resolvePromise) => { release = resolvePromise; });
    const logs = [];
    const rebuilding = new InsightsCollector({
      repo,
      immich: new InstantFilteringImmich(LIBRARY, { gate }),
      config: CONFIG,
      log: (line) => logs.push(line),
    });
    rebuilding.checkStaleness();
    assert.equal(rebuilding.isRunning(), true);
    assert.equal(rebuilding.snapshot().dayBasis, undefined);
    release();
    await waitForIdle(rebuilding);
    assert.equal(rebuilding.status().phase, 'done', rebuilding.status().error);
    assert.equal(rebuilding.snapshot().dayBasis, INSIGHTS_DAY_BASIS);
    assert.deepEqual(yearCounts(rebuilding.snapshot()), [[2026, 4], [2027, 1]]);
    assert.ok(logs.some((line) => /counts days in UTC/.test(line)));
  });
});
