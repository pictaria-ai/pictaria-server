import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';

import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { ImmichApiError } from '../../src/immich.mjs';
import { createAlbumsRoutes } from '../../src/routes/albums.mjs';
import { cleanupAfter, findChrome, launchChrome, ROOT } from './harness.mjs';

// Albums that are not updating, on the home page and the Albums page (PIC-558),
// and the rows for refused photos, short tries and swapped albums (PIC-553).
// The pages, rule store and album routes are the real ones. Immich, the other
// API answers, and every album, person and place are made up here.

const PUBLIC = join(ROOT, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const DAY = 86_400_000;
const daysFromNow = (days) => new Date(Date.now() + days * DAY).toISOString();
const names = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);

const OTHER_ANSWERS = {
  '/api/health': { ok: true, authRequired: true, immichConfigured: true, serverVersion: '1.3.0', immich: 'connected', immichVersion: '4.0.1' },
  '/api/session': { authenticated: true },
  '/api/support/status': {},
  '/api/enrich/status': { enabled: true, library: { enrichedTotal: 1, curatedTotal: 1 } },
  '/api/insights': {},
  '/api/frame/status': {},
  '/api/frame/stats': { ledgerAvailable: false },
  '/api/enrich/embeddings': { enabled: false },
};

const TIMED_OUT = 'Immich request failed: timed out after 60000ms';
const REFUSED = 'This album needs up to 603 searches in Immich, and one update can make 500. '
  + 'Create a new album with fewer people, tags, cities or countries. Photos already in this album stay.';
const HELD = 'This update would remove 80 of 120 photos and leave 40. Immich search results may be incomplete.';

async function startFixture(track, rules) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-not-updating-'));
  track(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SmartAlbumStore(join(dir, 'albums.json'), { installationSecret: Buffer.alloc(32, 7) });
  for (const rule of rules) {
    await store.addJob({
      albumId: `album-${rule.id}`, query: '', filters: { cities: ['Port Alder'], excludeTags: [] },
      smart: true, enabled: true, intervalDays: 7, includeAllResults: true,
      lastRunAt: daysFromNow(-1), lastSuccessAt: daysFromNow(-1), nextRunAt: daysFromNow(6),
      lastResult: { rankedCount: 12, addedCount: 1, removedCount: 0 },
      ...rule,
    });
  }
  const immich = {
    failure: null,
    members: ['photo'],
    matches: ['photo'],
    refuses: () => false,
    page: (ids) => ({ assets: { items: ids.map((id) => ({ id, type: 'IMAGE', createdAt: daysFromNow(-60) })), nextPage: null } }),
    async getServerVersion() { if (this.failure) throw this.failure; return { major: 4, minor: 0, patch: 1 }; },
    async searchMetadata(body) { return this.page(body.albumIds ? this.members : this.matches); },
    async searchSmart() { if (this.failure) throw this.failure; return this.page(this.matches); },
    async listTags() { return []; },
    async createAlbum() { return { id: 'new-album' }; },
    async addAssetsToAlbum(albumId, ids) {
      return ids.map((id) => (this.refuses(id) ? { id, success: false, error: 'no_permission' } : { id, success: true }));
    },
    async removeAssetsFromAlbum(albumId, ids) { return ids.map((id) => ({ id, success: true })); },
  };
  const albums = createAlbumsRoutes({
    immich, store, config: { albums: { searchPageSize: 1000, maxSearchPages: 25 } }, requireImmich: () => true,
  });
  const json = (response, status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture');
    if (url.pathname in OTHER_ANSWERS) return json(response, 200, OTHER_ANSWERS[url.pathname]);
    try {
      if (await albums(request, response, url)) return undefined;
    } catch (error) {
      return json(response, error.status ?? 502, { error: { message: error.message } });
    }
    const file = normalize(join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
    const body = file.startsWith(PUBLIC) ? await readFile(file).catch(() => null) : null;
    if (!body) return json(response, 404, { error: { message: 'Not found' } });
    response.writeHead(200, { 'content-type': TYPES[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' });
    return response.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  track(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { base: `http://127.0.0.1:${server.address().port}`, immich, store };
}

const refusedFilters = {
  peopleMatchMode: 'any', people: names('Person', 10).map((name) => ({ id: name, name })),
  tagMatchMode: 'any', tags: names('Tag', 6).map((name) => ({ id: name, name, value: name })),
  cities: names('City', 10), excludeTags: [{ id: 'never', name: 'frame/never-show', value: 'frame/never-show' }],
};

test('albums that are not updating are named on the Albums page and counted on the home page', { timeout: 120_000 }, async (t) => {
  if (!findChrome()) return t.skip('Chrome required');
  const track = cleanupAfter(t);
  const since = daysFromNow(-134);
  const { base, immich, store } = await startFixture(track, [
    { id: 'refused', albumName: 'Trips with friends', filters: refusedFilters, lastSuccessAt: since },
    { id: 'failed', albumName: '<b>Snow</b> days', lastError: TIMED_OUT, lastSuccessAt: daysFromNow(-8) },
    { id: 'held', albumName: 'Lighthouses', query: 'lighthouse', filters: {}, lastHold: { message: HELD, confirmation: 'proposal' } },
    { id: 'paused', albumName: 'Old harbour', enabled: false, nextRunAt: null, lastError: TIMED_OUT, lastSuccessAt: null },
    { id: 'garden', albumName: 'Garden in bloom' },
  ]);
  const browser = track(await launchChrome());
  const page = await browser.newPage();
  const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const day = (iso) => page.evaluate(`new Date(${JSON.stringify(iso)}).toLocaleDateString([], { month: 'long', day: 'numeric' })`);
  const home = async () => {
    await page.navigate(`${base}/?case=${Math.random().toString(36).slice(2)}`);
    await page.waitFor('document.getElementById("albumsStatus").textContent !== "—"');
    return page.evaluate('({ text: albumsStatus.textContent, dot: albumsDot.className })');
  };
  const openAlbums = async () => {
    await page.navigate(`${base}/albums.html?case=${Math.random().toString(36).slice(2)}`);
    await page.waitFor('document.querySelectorAll(".job-row").length === 5 && !document.querySelector("#refreshButton").disabled');
  };
  const run = async (id, toast) => {
    await page.evaluate(`document.querySelector('#toast').textContent = ''; document.querySelector('#job-${id} .job-controls button').click()`);
    await page.waitFor(`document.querySelector('#toast').textContent.startsWith(${JSON.stringify(toast)}) && !document.querySelector('#refreshButton').disabled`);
  };

  // The paused album has an error too, but nobody expects it to update.
  assert.deepEqual(await home(), { text: '5 albums · 2 not updating', dot: 'p-dot warn' });
  await openAlbums();
  assert.equal(await text('#jobsNotice'), '2 albums are not updating: <b>Snow</b> days, Lighthouses.');
  assert.equal(await text('#job-refused .job-failed'), null);

  // A manual run that is refused shows in its row without a page refresh.
  await run('refused', 'This album needs up to 603 searches');
  assert.equal(await text('#job-refused .job-failed'), `Not updated since ${await day(since)}. ${REFUSED}`);
  assert.match(await text('#job-refused .job-meta'), /Last success: /);
  assert.equal(await text('#jobsNotice'), '3 albums are not updating: <b>Snow</b> days, Lighthouses, Trips with friends.');

  const snow = await store.getJob('failed');
  assert.equal(await text('#job-failed .job-failed'),
    `Not updated since ${await day(snow.lastSuccessAt)}. ${TIMED_OUT}. Pictaria tries again on ${await day(snow.nextRunAt)}. Choose Run to try sooner.`);
  assert.equal(await text('#job-paused .job-failed'), `Never updated. ${TIMED_OUT}.`);
  assert.equal(await text('#job-held .job-failed'), null);
  assert.equal(await text('#job-held .job-hold'), `Album unchanged. ${HELD}Update anyway`);
  assert.equal(await text('#job-garden .job-failed'), null);
  assert.match(await text('#job-garden .job-meta'), /Last run: /);
  assert.deepEqual(await home(), { text: '5 albums · 3 not updating', dot: 'p-dot warn' });

  // Due already, for example after downtime: no promise for a day in the past.
  await store.updateJob('failed', () => ({ nextRunAt: daysFromNow(-1) }));
  await openAlbums();
  assert.equal(await text('#job-failed .job-failed'), `Not updated since ${await day(snow.lastSuccessAt)}. ${TIMED_OUT}.`);

  await page.evaluate('document.querySelectorAll("#jobsNotice a")[2].click()');
  assert.equal(await page.evaluate('document.activeElement.id'), 'job-refused');

  for (const [width, mobile] of [[1280, false], [390, true], [320, true]]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile });
    assert.deepEqual(await page.evaluate(`({
      pageScrolls: document.documentElement.scrollWidth > innerWidth,
      clipped: [...document.querySelectorAll('.job-failed, #jobsNotice')].some((box) => box.scrollWidth > box.clientWidth),
    })`), { pageScrolls: false, clipped: false }, `${width}px`);
  }

  // A failing run of a healthy album shows right away, and a good one clears it.
  immich.failure = new Error(TIMED_OUT);
  await run('garden', TIMED_OUT);
  assert.match(await text('#job-garden .job-failed'), /^Not updated since /);
  assert.match(await text('#jobsNotice'), /^4 albums are not updating: /);
  immich.failure = null;
  await run('garden', 'Added ');
  await run('failed', 'Added ');
  assert.equal(await text('#job-garden .job-failed'), null);
  assert.equal(await text('#jobsNotice'), '2 albums are not updating: Lighthouses, Trips with friends.');

  await store.deleteJob('held');
  assert.deepEqual(await home(), { text: '4 albums · 1 not updating', dot: 'p-dot warn' });
  await store.deleteJob('refused');
  assert.deepEqual(await home(), { text: '3 albums · 2 scheduled', dot: 'p-dot ok' });
  await page.navigate(`${base}/albums.html`);
  await page.waitFor('document.querySelectorAll(".job-row").length === 3');
  assert.equal(await page.evaluate('document.querySelector("#jobsNotice").hidden'), true);
});

test('rows for refused photos, short tries and swapped albums', { timeout: 120_000 }, async (t) => {
  if (!findChrome()) return t.skip('Chrome required');
  const track = cleanupAfter(t);
  const old = (count) => names('old', count);
  const { base, immich, store } = await startFixture(track, [
    { id: 'lighthouses', albumName: 'Lighthouses', query: 'lighthouse', filters: { excludeTags: [] }, includeAllResults: false, maxResults: 120 },
    { id: 'garden', albumName: 'Garden in bloom', filters: { cities: ['Port Alder'], excludeTags: [] } },
  ]);
  const browser = track(await launchChrome());
  const page = await browser.newPage();
  const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const day = (iso) => page.evaluate(`new Date(${JSON.stringify(iso)}).toLocaleDateString([], { month: 'long', day: 'numeric' })`);
  const time = (iso) => page.evaluate(`new Date(${JSON.stringify(iso)}).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })`);
  const openAlbums = async () => {
    await page.navigate(`${base}/albums.html?case=${Math.random().toString(36).slice(2)}`);
    await page.waitFor('document.querySelectorAll(".job-row").length === 2 && !document.querySelector("#refreshButton").disabled');
  };
  const click = async (selector, toast) => {
    await page.evaluate(`document.querySelector('#toast').textContent = ''; document.querySelector(${JSON.stringify(selector)}).click()`);
    await page.waitFor(`document.querySelector('#toast').textContent.startsWith(${JSON.stringify(toast)}) && !document.querySelector('#refreshButton').disabled`);
  };
  const run = (id, toast) => click(`#job-${id} .job-controls button`, toast);
  const fits = async () => {
    for (const [width, mobile] of [[1280, false], [390, true], [320, true]]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile });
      assert.deepEqual(await page.evaluate(`({
        pageScrolls: document.documentElement.scrollWidth > innerWidth,
        clipped: [...document.querySelectorAll('.job-hold, .job-failed, #jobsNotice')].some((box) => box.scrollWidth > box.clientWidth),
      })`), { pageScrolls: false, clipped: false }, `${width}px`);
    }
  };
  await openAlbums();

  // One of five new photos refused: updated, so nothing is "not updating".
  immich.members = old(50);
  immich.matches = [...names('new', 5), ...old(50).slice(5)];
  immich.refuses = (id) => id === 'new 3';
  await run('garden', 'Added 4 new assets. Removed 4 ');
  let next = await day((await store.getJob('garden')).nextRunAt);
  assert.equal(await text('#job-garden .job-hold'),
    `Partly updated. Immich refused 1 of 5 new photos, so 1 older photo stays in its place. Pictaria tries again on ${next}. Choose Run to try sooner.`);
  assert.equal(await text('#job-garden .job-failed'), null);
  assert.equal(await page.evaluate('document.querySelector("#jobsNotice").hidden'), true);
  await fits();

  immich.refuses = (id) => ['new 3', 'new 4'].includes(id);
  await run('garden', 'Added 3 new assets. Removed 3 ');
  assert.match(await text('#job-garden .job-hold'), /^Partly updated\. Immich refused 2 of 5 new photos, so 2 older photos stay in their place\. /);

  // All refused.
  const since = await day((await store.getJob('garden')).lastSuccessAt);
  immich.refuses = () => true;
  await run('garden', 'Immich refused all 5 new photos');
  next = await day((await store.getJob('garden')).nextRunAt);
  assert.equal(await text('#job-garden .job-failed'),
    `Not updated since ${since}. Immich refused all 5 new photos, so the album keeps its old ones. Pictaria tries again on ${next}. Choose Run to try sooner.`);
  assert.equal(await text('#job-garden .job-hold'), null);
  assert.equal(await text('#jobsNotice'), '1 album is not updating: Garden in bloom.');

  // No answer from Immich: waiting for a short try, and not counted.
  immich.failure = new ImmichApiError(TIMED_OUT);
  await run('garden', TIMED_OUT);
  assert.equal(await text('#job-garden .job-failed'), null);
  assert.match(await text('#job-garden .job-hold'),
    /^Waiting for Immich\. Immich did not answer within 60 seconds\. Pictaria tries again (today|tomorrow) at .+\. Choose Run to try sooner\.$/);
  assert.equal(await page.evaluate('document.querySelector("#jobsNotice").hidden'), true);
  await page.navigate(base);
  await page.waitFor('document.getElementById("albumsStatus").textContent !== "—"');
  assert.deepEqual(await page.evaluate('({ text: albumsStatus.textContent, dot: albumsDot.className })'), { text: '2 albums · 2 scheduled', dot: 'p-dot ok' });

  // The words for the day, and none for a try that is already due. The page's
  // clock shows noon, so that this works at any hour.
  const localTime = (days, hours, minutes) => {
    const date = new Date();
    date.setDate(date.getDate() + days);
    date.setHours(hours, minutes, 0, 0);
    return date.getTime();
  };
  const noon = await page.send('Page.addScriptToEvaluateOnNewDocument', { source: `
    const RealDate = Date;
    globalThis.Date = class extends RealDate {
      constructor(...args) { super(...(args.length ? args : [${localTime(0, 12, 0)}])); }
      static now() { return ${localTime(0, 12, 0)}; }
    };
  ` });
  for (const [nextRunAt, wait, sentence] of [
    [localTime(0, 12, 15), 15 * 60_000, ' Pictaria tries again today at TIME. Choose Run to try sooner.'],
    [localTime(1, 4, 45), 12 * 3_600_000, ' Pictaria tries again tomorrow at TIME. Choose Run to try sooner.'],
    [localTime(0, 11, 59), 15 * 60_000, ''],
  ]) {
    await store.updateJob('garden', () => ({
      lastError: 'Immich is in maintenance mode.', lastRunAt: new Date(nextRunAt - wait).toISOString(), nextRunAt: new Date(nextRunAt).toISOString(),
    }));
    await openAlbums();
    assert.equal(await text('#job-garden .job-hold'), `Waiting for Immich. Immich is in maintenance mode.${sentence.replace('TIME', await time(nextRunAt))}`);
    await fits();
  }
  await page.send('Page.removeScriptToEvaluateOnNewDocument', noon);
  await openAlbums();

  // A text search that would swap most of the album, then a changed result.
  immich.failure = null;
  immich.refuses = () => false;
  immich.members = old(120);
  immich.matches = [...names('other', 119), 'old 120'];
  await run('lighthouses', 'Album unchanged');
  assert.equal(await text('#job-lighthouses .job-hold'), 'Album unchanged. This update would replace 119 of 120 photos with others that were already in Immich. '
    + 'Immich may still be rebuilding Smart Search. If so, choose Run when it has finished.Update anyway');
  assert.equal(await text('#jobsNotice'), '1 album is not updating: Lighthouses.');
  await fits();
  immich.matches = [...names('other', 3), ...old(120).slice(3)];
  await click('#job-lighthouses .job-hold button', 'Album unchanged');
  assert.equal(await text('#job-lighthouses .job-hold'),
    'Album unchanged. The result changed. This update would now add 3 photos and remove 3. Choose Run to update the album.');

  // A new album whose photos are all refused shows without a page refresh.
  immich.members = [];
  immich.matches = names('boat', 50);
  immich.refuses = () => true;
  await page.evaluate(`
    document.querySelector('#albumNameInput').value = 'Old harbour';
    document.querySelector('#queryInput').value = 'harbour';
  `);
  await click('#createButton', 'Immich refused all 50 photos.');
  const created = (await store.listJobs()).find((job) => job.albumName === 'Old harbour');
  assert.equal(await text(`[id="job-${created.id}"] .job-failed`),
    `Never updated. Immich refused all 50 photos. Pictaria tries again on ${await day(created.nextRunAt)}. Choose Run to try sooner.`);
  assert.equal(await page.evaluate('document.querySelectorAll(".job-row").length'), 3);
});
