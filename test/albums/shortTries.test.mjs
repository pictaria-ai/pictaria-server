import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { MAX_ALBUM_READ_REQUESTS, albumRead, albumReadConfig } from '../../src/albums/metadataSearch.mjs';
import { SmartAlbumScheduler } from '../../src/albums/scheduler.mjs';
import { createSmartAlbumJob, describeJobUpdates, runSmartAlbumJob } from '../../src/albums/smartAlbums.mjs';
import { describeOutage } from '../../src/albums/shortTries.mjs';
import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { ImmichApiError, ImmichClient } from '../../src/immich.mjs';
import { createAlbumsRoutes } from '../../src/routes/albums.mjs';

// When a scheduled update tries again after Immich gave no answer (PIC-537).
// The scheduler, rule store, album routes and Immich client are the real ones.
// Only the clock and Immich's HTTP answers are made up.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.parse('2026-12-26T10:00:00.000Z');
const WAITS = [15 * MINUTE, HOUR, 4 * HOUR, 12 * HOUR];
const albumsConfig = { searchPageSize: 1000, maxSearchPages: 25 };

const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const failWith = (status, body = { message: 'Made up failure' }) => () => answer(status, body);
const timeOut = () => { throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }); };
const noConnection = () => { throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') }); };

async function fixture(t, rule = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'warn', () => {});
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-short-tries-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'albums.json');
  const open = () => new SmartAlbumStore(file, { installationSecret: Buffer.alloc(32, 7) });

  const state = { fail: null, searches: 0, maintenance: null };
  const immich = new ImmichClient({
    baseUrl: 'http://immich.invalid', apiKey: 'made-up', timeoutMs: 60_000,
    async fetchImpl(url, { method, body }) {
      const path = new URL(url).pathname;
      if (path === '/api/server/config') return state.maintenance ? state.maintenance() : answer(200, { maintenanceMode: false });
      if (path === '/api/search/metadata') state.searches += 1;
      if (state.fail) return state.fail(path);
      if (path === '/api/server/version') return answer(200, { major: 4, minor: 0, patch: 1 });
      if (path === '/api/search/metadata') {
        return answer(200, { assets: { items: [{ id: 'photo', type: 'IMAGE', createdAt: '2026-01-01T00:00:00.000Z' }], nextPage: null } });
      }
      if (path === '/api/albums' && method === 'POST') return answer(201, { id: 'album' });
      if (path.endsWith('/assets')) return answer(200, JSON.parse(body).ids.map((id) => ({ id, success: true })));
      return answer(200, []);
    },
  });

  const app = { store: open() };
  await app.store.addJob({
    id: 'rule', albumId: 'album', albumName: 'Lighthouses', query: '', filters: { cities: ['Port Alder'], excludeTags: [] },
    smart: true, enabled: true, intervalDays: 7, includeAllResults: true,
    createdAt: new Date(START - 30 * DAY).toISOString(),
    lastRunAt: new Date(START - 7 * DAY).toISOString(),
    lastSuccessAt: new Date(START - 7 * DAY).toISOString(),
    nextRunAt: new Date(START).toISOString(),
    lastResult: { rankedCount: 1, addedCount: 0, removedCount: 0 },
    ...rule,
  });
  const job = () => app.store.getJob('rule');
  return {
    state, immich, app, job,
    restart() { app.store = open(); },
    at: (time) => t.mock.timers.setTime(time),
    tick: () => new SmartAlbumScheduler({ immich, store: app.store, config: albumsConfig }).tick(new Date()),
    // The wait between the last run and the next one.
    async gap() { const { lastRunAt, nextRunAt } = await job(); return Date.parse(nextRunAt) - Date.parse(lastRunAt); },
    run: () => runSmartAlbumJob({ immich, store: app.store, config: albumsConfig, jobId: 'rule' }),
    async patch(body) {
      const data = JSON.stringify(body);
      const request = Object.assign(Readable.from([data]), {
        method: 'PATCH', headers: { 'content-type': 'application/json', 'content-length': String(data.length) },
      });
      const response = { writeHead(status) { this.status = status; }, end() {} };
      const route = createAlbumsRoutes({ immich, store: app.store, config: { albums: albumsConfig }, requireImmich: () => true });
      await route(request, response, new URL('http://fixture/api/albums/jobs/rule'));
      assert.equal(response.status, 200);
    },
  };
}

const waiting = { notUpdating: false, waitingForImmich: true, refusedByLimit: false };
const notUpdating = { notUpdating: true, waitingForImmich: false, refusedByLimit: false };
const updating = { notUpdating: false, waitingForImmich: false, refusedByLimit: false };

for (const intervalDays of [1, 7]) {
  test(`an update that Immich does not answer tries again after 15 minutes, 1, 4 and 12 hours, every ${intervalDays} day(s)`, async (t) => {
    const { state, job, at, tick, gap } = await fixture(t, { intervalDays });
    state.fail = timeOut;
    let now = START;
    for (const wait of WAITS) {
      await tick();
      const { lastError, lastResult, lastSuccessAt } = await job();
      assert.equal(lastError, 'Immich did not answer within 60 seconds.');
      assert.equal(lastResult.rankedCount, 1);
      assert.equal(lastSuccessAt, new Date(START - 7 * DAY).toISOString());
      assert.equal(await gap(), wait);
      assert.deepEqual(describeJobUpdates(await job()), waiting);
      // Nothing happens before the wait is over.
      at(now + wait - 1);
      await tick();
      assert.equal((await job()).lastRunAt, new Date(now).toISOString());
      now += wait;
      at(now);
    }
    // The last short try fails too. The next update is where it would have been
    // without them: one interval after the first failed update.
    await tick();
    const failed = await job();
    assert.equal(failed.nextRunAt, new Date(START + intervalDays * DAY).toISOString());
    assert.equal(failed.lastError, 'Immich request failed: timed out after 60000ms');
    assert.deepEqual(describeJobUpdates(failed), notUpdating);

    // A normal update that fails again starts from the first wait.
    at(START + intervalDays * DAY);
    await tick();
    assert.equal(await gap(), WAITS[0]);
    assert.deepEqual(describeJobUpdates(await job()), waiting);
  });
}

test('a short try that works puts the album back on its normal interval', async (t) => {
  const { state, job, at, tick, gap } = await fixture(t);
  state.fail = failWith(503);
  await tick();
  state.fail = null;
  at(START + WAITS[0]);
  await tick();
  const updated = await job();
  assert.equal(updated.lastError, null);
  assert.equal(updated.lastSuccessAt, new Date(START + WAITS[0]).toISOString());
  assert.equal(await gap(), 7 * DAY);
  assert.deepEqual(describeJobUpdates(updated), updating);
  // Without a failure no pair of times means a short try.
  const soon = { ...updated, nextRunAt: new Date(Date.parse(updated.lastRunAt) + WAITS[0]).toISOString() };
  assert.deepEqual(describeJobUpdates(soon), updating);
  assert.deepEqual(describeJobUpdates({ ...soon, lastError: 'Made up failure' }), waiting);
});

test('each failure that gets short tries has a plain sentence, and the others keep today\'s text and interval', async (t) => {
  const maintenance = () => answer(200, { maintenanceMode: true });
  const cases = [
    [timeOut, 'Immich did not answer within 60 seconds.'],
    [noConnection, 'The connection to Immich failed.'],
    [failWith(500), 'Immich had an internal error.'],
    [failWith(502), 'Immich is not available right now.'],
    [failWith(503), 'Immich is not available right now.'],
    [failWith(504), 'Immich is not available right now.'],
    [failWith(429), 'Immich is receiving too many requests right now.'],
    [failWith(408), 'Immich did not receive the request in time.'],
    [failWith(404), 'Immich is in maintenance mode.', maintenance],
    [failWith(404), 'Immich does not answer searches right now.'],
    [failWith(404), 'Immich does not answer searches right now.', timeOut],
    [failWith(400), null],
    [failWith(401), null],
    [failWith(403), null],
    // Immich answered, but not with a search result.
    [() => new Response('<html>Sign in</html>', { status: 200 }), null],
    [(path) => answer(200, path === '/api/search/metadata' ? { assets: null } : { major: 4, minor: 0, patch: 1 }), null],
  ];
  for (const [index, [fail, sentence, config = null]] of cases.entries()) {
    await t.test(`${index}: ${sentence ?? 'no short tries'}`, async (t) => {
      const { state, job, tick, gap } = await fixture(t);
      Object.assign(state, { fail, maintenance: config });
      await tick();
      const failed = await job();
      if (sentence) {
        assert.equal(failed.lastError, sentence);
        assert.equal(await gap(), WAITS[0]);
        assert.deepEqual(describeJobUpdates(failed), waiting);
      } else {
        assert.ok(failed.lastError);
        assert.equal(await gap(), 7 * DAY);
        assert.deepEqual(describeJobUpdates(failed), notUpdating);
      }
    });
  }
});

test('the sentence for a timeout uses the timeout that is set', async () => {
  for (const [ms, sentence] of [
    [60_000, 'Immich did not answer within 60 seconds.'],
    [90_000, 'Immich did not answer within 90 seconds.'],
    [1_000, 'Immich did not answer within 1 second.'],
    [200, 'Immich did not answer within 1 second.'],
  ]) {
    assert.equal(await describeOutage(new ImmichApiError(`Immich request failed: timed out after ${ms}ms`)), sentence);
  }
});

test('a restart between two tries keeps the place in the row of waits', async (t) => {
  const { state, job, at, tick, gap, restart } = await fixture(t);
  state.fail = timeOut;
  await tick();
  restart();
  assert.deepEqual(describeJobUpdates(await job()), waiting);
  await tick();
  assert.equal((await job()).lastRunAt, new Date(START).toISOString(), 'a restart alone starts no try');
  at(START + WAITS[0]);
  await tick();
  assert.equal(await gap(), WAITS[1]);
  // Pictaria was off when the second try was due: it runs late, and the third follows.
  restart();
  at(START + 3 * DAY);
  await tick();
  assert.equal(await gap(), WAITS[2]);
  assert.equal((await job()).scheduleQuarantined, false);
});

test('a changed interval or a pause ends the short tries, and the next failure starts them again', async (t) => {
  for (const change of [
    async ({ patch }) => patch({ intervalDays: 1 }),
    async ({ patch, job }) => {
      await patch({ enabled: false });
      const paused = await job();
      assert.equal(paused.nextRunAt, null);
      assert.deepEqual(describeJobUpdates(paused), updating);
      await patch({ enabled: true });
    },
  ]) {
    const setup = await fixture(t);
    const { state, job, at, tick, gap } = setup;
    state.fail = timeOut;
    await tick();
    at(START + WAITS[0]);
    await tick();
    assert.equal(await gap(), WAITS[1]);

    await change(setup);
    const { intervalDays } = await job();
    assert.equal(await gap(), intervalDays * DAY);
    assert.deepEqual(describeJobUpdates(await job()), notUpdating);
    at(START + WAITS[0] + intervalDays * DAY);
    await tick();
    assert.equal(await gap(), WAITS[0]);
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('a change saved while an update runs counts, whatever that update then does', async (t) => {
  const { state, immich, app, job, at, tick, gap, patch } = await fixture(t, { intervalDays: 1 });
  state.fail = timeOut;
  await tick();
  at(START + WAITS[0]);
  // The interval changes during the first short try. The old row of waits ends:
  // this failure is the first one of the new interval.
  state.fail = async () => { state.fail = failWith(503); await patch({ intervalDays: 7 }); return answer(503, {}); };
  await tick();
  assert.equal((await job()).intervalDays, 7);
  assert.equal(await gap(), WAITS[0]);
  for (const wait of WAITS) {
    assert.equal(await gap(), wait);
    at(Date.parse((await job()).nextRunAt));
    await tick();
  }
  assert.equal((await job()).nextRunAt, new Date(START + WAITS[0] + 7 * DAY).toISOString());

  // Paused during an update: no next run, and Enable plans a normal one.
  state.fail = async () => { await patch({ enabled: false }); return answer(503, {}); };
  at(START + WAITS[0] + 7 * DAY);
  await tick();
  assert.equal((await job()).nextRunAt, null);
  assert.equal((await job()).enabled, false);
  await patch({ enabled: true });
  assert.equal(await gap(), 7 * DAY);

  // The same during the first fill of a new album.
  state.fail = null;
  await app.store.deleteJob('rule');
  const { fetchImpl } = immich;
  immich.fetchImpl = async (url, init) => {
    if (!new URL(url).pathname.endsWith('/assets')) return fetchImpl(url, init);
    const [created] = await app.store.listJobs();
    await app.store.updateJob(created.id, () => ({ enabled: false, nextRunAt: null }));
    return answer(503, {});
  };
  await assert.rejects(createSmartAlbumJob({ immich, store: app.store, config: albumsConfig, input: {
    query: '', albumName: 'Old harbour', filters: { cities: ['Port Alder'], excludeTags: [] },
    smart: true, intervalDays: 1, includeAllResults: true,
  } }));
  const [paused] = await app.store.listJobs();
  assert.deepEqual([paused.enabled, paused.nextRunAt], [false, null]);
});

test('the scheduler leaves an album alone that a Run already took care of', async (t) => {
  const { state, app, job, at, tick, gap, run } = await fixture(t);
  await app.store.addJob({ ...await job(), id: 'first', albumName: 'Old harbour', nextRunAt: new Date(START - 1).toISOString() });
  // Listed first, so its update runs while "rule" waits for its turn.
  await app.store.deleteJob('rule');
  await app.store.addJob({ ...(await app.store.getJob('first')), id: 'rule', albumName: 'Lighthouses' });
  let manual = null;
  state.fail = () => {
    state.fail = timeOut;
    manual = run().catch(() => {}).then(() => at(START + 30_000));
    return manual.then(() => answer(503, {}));
  };
  await tick();
  assert.equal((await job()).lastRunAt, new Date(START).toISOString());
  assert.equal(await gap(), WAITS[0], 'the first wait is not used up');
});

test('a late last try does not move the next normal update, however little time is left', async (t) => {
  // After the last try this much time is left until the normal update. Three of
  // them are as long as a wait, but no short try follows.
  for (const left of [4 * HOUR + 45 * MINUTE, WAITS[2], WAITS[1], WAITS[0]]) {
    const { state, job, at, tick, gap } = await fixture(t, { intervalDays: 1 });
    state.fail = timeOut;
    for (const wait of WAITS) {
      await tick();
      assert.equal(await gap(), wait);
      at(Date.parse((await job()).nextRunAt));
    }
    at(START + DAY - left);
    await tick();
    const failed = await job();
    assert.ok(Math.abs(Date.parse(failed.nextRunAt) - (START + DAY)) <= 1);
    assert.equal(failed.lastError, 'Immich request failed: timed out after 60000ms');
    assert.deepEqual(describeJobUpdates(failed), notUpdating);
    at(Date.parse(failed.nextRunAt));
    await tick();
    assert.equal(await gap(), WAITS[0], 'the normal update starts the waits again');
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
});

test('the wait after a slow update starts when that update fails', async (t) => {
  const { state, job, at, tick, gap } = await fixture(t, { intervalDays: 1 });
  const slow = 16 * MINUTE + 40_000;
  state.fail = () => { at(Date.now() + slow); return answer(503, {}); };
  let now = START;
  for (const wait of WAITS) {
    await tick();
    now += slow;
    assert.equal((await job()).nextRunAt, new Date(now + wait).toISOString());
    assert.equal(await gap(), wait);
    assert.deepEqual(describeJobUpdates(await job()), waiting);
    // The scheduler looks again at once, and Immich gets its time to recover.
    const { searches } = state;
    await tick();
    assert.equal(state.searches, searches);
    now += wait;
    at(now);
  }
  await tick();
  assert.deepEqual(describeJobUpdates(await job()), notUpdating);
  assert.ok(Date.parse((await job()).nextRunAt) > now + slow);

  // Slower than what is left of the interval: the next update is still ahead.
  state.fail = () => { at(Date.now() + 2 * DAY); return answer(401, {}); };
  at(Date.parse((await job()).nextRunAt));
  await tick();
  assert.ok(Date.parse((await job()).nextRunAt) > Date.now());
});

test('asking about maintenance mode stays inside the limits of an update', async () => {
  const config = albumReadConfig(albumsConfig);
  let asked = 0;
  const immich = { async requestJson() { asked += 1; return { maintenanceMode: true }; } };
  const notFound = new ImmichApiError('Not found', 404);
  assert.equal(await describeOutage(notFound, immich, config), 'Immich is in maintenance mode.');
  for (let read = 1; read < MAX_ALBUM_READ_REQUESTS; read += 1) await albumRead(config, async () => null);
  assert.equal(await describeOutage(notFound, immich, config), 'Immich does not answer searches right now.');
  assert.equal(asked, 1);
});

test('other changes to a waiting rule keep the planned try', async (t) => {
  const { state, job, tick, gap, patch } = await fixture(t);
  state.fail = timeOut;
  await tick();
  await patch({ includeAllResults: false, maxResults: 25, intervalDays: 7 });
  assert.equal(await gap(), WAITS[0]);
  assert.deepEqual(describeJobUpdates(await job()), waiting);
});

test('a Run between two tries starts the waits again, and a paused rule gets none', async (t) => {
  const { state, job, at, tick, gap, run, patch } = await fixture(t);
  state.fail = timeOut;
  await tick();
  at(START + WAITS[0]);
  await tick();
  at(START + WAITS[0] + 10 * MINUTE);
  await assert.rejects(run(), /timed out after 60000ms/);
  assert.equal(await gap(), WAITS[0]);
  assert.equal((await job()).lastError, 'Immich did not answer within 60 seconds.');

  await patch({ enabled: false });
  await assert.rejects(run());
  const paused = await job();
  assert.equal(paused.nextRunAt, null);
  assert.equal(paused.lastError, 'Immich request failed: timed out after 60000ms');
  assert.deepEqual(describeJobUpdates(paused), updating);

  await patch({ enabled: true });
  state.fail = null;
  await run();
  assert.equal(await gap(), 7 * DAY);
  assert.deepEqual(describeJobUpdates(await job()), updating);
});

test('a clock that jumps moves a try but never loses its place', async (t) => {
  const { state, job, at, tick, gap } = await fixture(t);
  state.fail = timeOut;
  await tick();
  // Forwards, for example when the clock is set after a power cut.
  at(START + 40 * DAY);
  await tick();
  assert.equal(await gap(), WAITS[1]);
  // Backwards: like every scheduled update, the try waits for its own time.
  at(START);
  await tick();
  assert.equal((await job()).lastRunAt, new Date(START + 40 * DAY).toISOString());
  assert.deepEqual(describeJobUpdates(await job()), waiting);
  at(START + 40 * DAY + WAITS[1]);
  await tick();
  assert.equal(await gap(), WAITS[2]);
});

test('a first fill that Immich does not answer gets the same short tries', async (t) => {
  const { state, immich, app, at, tick } = await fixture(t);
  await app.store.deleteJob('rule');
  state.fail = null;
  const input = {
    query: '', albumName: 'Old harbour', filters: { cities: ['Port Alder'], excludeTags: [] },
    smart: true, intervalDays: 1, includeAllResults: true,
  };
  const immichFails = (path) => (path.endsWith('/assets') ? failWith(502)() : null);
  const { fetchImpl } = immich;
  immich.fetchImpl = async (url, init) => immichFails(new URL(url).pathname) ?? fetchImpl(url, init);
  await assert.rejects(createSmartAlbumJob({ immich, store: app.store, config: albumsConfig, input }));
  const [first] = await app.store.listJobs();
  assert.equal(first.lastError, 'Immich is not available right now.');
  assert.equal(Date.parse(first.nextRunAt) - Date.parse(first.lastRunAt), WAITS[0]);
  assert.deepEqual(describeJobUpdates(first), waiting);
  immich.fetchImpl = fetchImpl;
  at(START + WAITS[0]);
  await tick();
  const [filled] = await app.store.listJobs();
  assert.equal(filled.lastError, null);
  assert.equal(filled.lastSuccessAt, new Date(START + WAITS[0]).toISOString());
});

test('an album that is held still counts as not updating while a try waits', async (t) => {
  const { state, job, tick } = await fixture(t, { lastHold: { message: 'Made up hold', confirmation: null } });
  state.fail = timeOut;
  await tick();
  assert.equal((await job()).lastHold.message, 'Made up hold');
  assert.deepEqual(describeJobUpdates(await job()), { ...waiting, notUpdating: true });
});
