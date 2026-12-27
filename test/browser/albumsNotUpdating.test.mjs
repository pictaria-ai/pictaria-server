import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';

import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { createAlbumsRoutes } from '../../src/routes/albums.mjs';
import { cleanupAfter, findChrome, launchChrome, ROOT } from './harness.mjs';

// Albums that are not updating, on the home page and the Albums page (PIC-558).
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
    down: false,
    async getServerVersion() { if (this.down) throw new Error(TIMED_OUT); return { major: 4, minor: 0, patch: 1 }; },
    async searchMetadata() { return { assets: { items: [{ id: 'photo', type: 'IMAGE' }], nextPage: null } }; },
    async addAssetsToAlbum(albumId, ids) { return ids.map((id) => ({ id, success: true })); },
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
  immich.down = true;
  await run('garden', TIMED_OUT);
  assert.match(await text('#job-garden .job-failed'), /^Not updated since /);
  assert.match(await text('#jobsNotice'), /^4 albums are not updating: /);
  immich.down = false;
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
