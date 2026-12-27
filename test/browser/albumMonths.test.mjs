import test from 'node:test';
import assert from 'node:assert/strict';

import { startFixture } from './albumsFixture.mjs';
import { cleanupAfter, findChrome, launchChrome } from './harness.mjs';

// Months of a rule, in the form and in the row of its album (PIC-566).

const ON = 'Only photos taken in these months, in any year. Choose none for the whole year.';
const OFF = 'Months work only without a text search. Clear Immich Text Search to choose months.';
const UNREADABLE = "The months of this rule can't be read, so Pictaria does not update the album. "
  + 'Create a new album to replace it. Photos already in this album stay.';

test('months are chosen in the form, shown in the summary and the row, and saved', { timeout: 120_000 }, async (t) => {
  if (!findChrome()) return t.skip('Chrome required');
  const track = cleanupAfter(t);
  const filters = (months) => ({ cities: ['Port Alder'], excludeTags: [], ...(months === undefined ? {} : { months }) });
  const { base, immich, store } = await startFixture(track, [
    { id: 'whole', albumName: 'Port Alder', filters: filters() },
    { id: 'dec', albumName: 'Decembers', filters: filters([12]) },
    { id: 'winter', albumName: 'Winters', filters: { ...filters([12, 1, 2]), takenAfter: '2015-01-01' } },
    { id: 'most', albumName: 'Most of the year', filters: filters([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]) },
  ]);
  immich.matches = ['photo'];
  const browser = track(await launchChrome());
  const page = await browser.newPage();
  const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  const open = async (rows) => {
    await page.navigate(`${base}/albums.html?case=${Math.random().toString(36).slice(2)}`);
    await page.waitFor(`document.querySelectorAll(".job-row").length === ${rows} && !document.querySelector("#refreshButton").disabled`);
  };
  const form = () => page.evaluate(`({
    chosen: [...document.querySelectorAll('#monthGrid input:checked + span')].map((month) => month.textContent).join(' '),
    off: [...document.querySelectorAll('#monthGrid input, #seasonRow button')].filter((control) => control.disabled).length,
    note: document.querySelector('#monthNote').textContent,
    summary: [...document.querySelectorAll('#ruleSummary li')].map((line) => line.textContent),
  })`);
  const month = (name) => page.evaluate(`[...document.querySelectorAll('#monthGrid label')].find((label) => label.textContent === '${name}').click()`);
  const season = (index) => page.evaluate(`document.querySelectorAll('#seasonRow button')[${index}].click()`);
  // What a screen reader says about the four season buttons.
  const pressed = () => page.evaluate(`[...document.querySelectorAll('#seasonRow button')].map((season) => season.getAttribute('aria-pressed'))`);
  const search = (query) => page.evaluate(`{ const input = document.querySelector('#queryInput'); input.value = ${JSON.stringify(query)}; input.dispatchEvent(new Event('input')); }`);

  await open(4);
  const row = (id) => text(`#job-${id} .job-query`);
  assert.equal(await row('whole'), 'City / Neighborhood: Port Alder');
  assert.equal(await row('dec'), 'City / Neighborhood: Port Alder | Every year: Dec');
  assert.match(await row('winter'), /^City \/ Neighborhood: Port Alder \| From: .+ \| Every year: Dec–Feb$/);
  assert.equal(await row('most'), 'City / Neighborhood: Port Alder | Every year: Jan, Mar–Dec');

  assert.equal(await text('.month-field legend'), 'Months, every year');
  assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('#seasonRow button')].map((season) => [season.firstChild.textContent, season.lastChild.textContent])`), [
    ['Dec–Feb', 'Winter (south: summer)'], ['Mar–May', 'Spring (south: fall)'],
    ['Jun–Aug', 'Summer (south: winter)'], ['Sep–Nov', 'Fall (south: spring)'],
  ]);
  assert.deepEqual(await form(), { chosen: '', off: 0, note: ON, summary: [] });
  await month('Dec');
  assert.deepEqual(await form(), { chosen: 'Dec', off: 0, note: ON, summary: ['Every year: Dec'] });
  await season(0);
  assert.deepEqual((await form()).summary, ['Every year: Dec–Feb']);
  assert.deepEqual(await pressed(), ['true', 'false', 'false', 'false']);
  await month('Jun');
  assert.deepEqual((await form()).summary, ['Every year: Jun, Dec–Feb']);
  assert.deepEqual(await pressed(), ['true', 'false', 'false', 'false']);

  // With the colors that Windows forces for high contrast.
  await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'forced-colors', value: 'active' }] });
  const [jan, mar] = await page.evaluate(`[0, 2].map((index) => getComputedStyle(document.querySelectorAll('#monthGrid span')[index]).backgroundColor)`);
  assert.notEqual(jan, mar, 'a chosen month looks different');
  await page.send('Emulation.setEmulatedMedia', { features: [] });

  // A text search turns the months off, and clearing it brings them back.
  await search('snow');
  assert.deepEqual(await form(), { chosen: '', off: 16, note: OFF, summary: ['Text Search: snow'] });
  assert.deepEqual(await pressed(), ['false', 'false', 'false', 'false']);
  // They stay off after a preview, which turns all buttons off for a moment.
  await page.evaluate(`document.querySelector('#previewButton').click()`);
  await page.waitFor(`document.querySelectorAll('.preview-tile').length === 1 && !document.querySelector('#previewButton').disabled`);
  assert.equal((await form()).off, 16);
  await season(1);
  await search('');
  assert.deepEqual(await form(), { chosen: 'Jan Feb Jun Dec', off: 0, note: ON, summary: ['Every year: Jun, Dec–Feb'] });

  // All four seasons are the whole year, which is no criterion.
  await month('Jun');
  for (const index of [1, 2, 3]) await season(index);
  assert.deepEqual((await form()).summary, []);
  for (const index of [1, 2, 3]) await season(index);
  assert.deepEqual((await form()).summary, ['Every year: Dec–Feb']);

  for (const [width, mobile] of [[1280, false], [390, true], [320, true]]) {
    await page.send('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile });
    assert.deepEqual(await page.evaluate(`({
      pageScrolls: document.documentElement.scrollWidth > innerWidth,
      clipped: [...document.querySelectorAll('.month-field, .month-grid span, .season-row button')].some((box) => box.scrollWidth > box.clientWidth),
    })`), { pageScrolls: false, clipped: false }, `${width}px`);
  }

  await page.evaluate(`document.querySelector('#albumNameInput').value = 'Every winter'; document.querySelector('#createButton').click()`);
  await page.waitFor(`document.querySelector('#toast').textContent === 'Created Every winter.' && document.querySelectorAll('.job-row').length === 5 && !document.querySelector('#refreshButton').disabled`);
  const created = (await store.listJobs()).find(({ albumName }) => albumName === 'Every winter');
  assert.deepEqual(created.filters.months, [1, 2, 12]);
  assert.equal(await text(`[id="job-${created.id}"] .job-query`), 'Every year: Dec–Feb');
  assert.deepEqual((await form()).chosen, '', 'the form starts empty again');
});

test('a row says that its months cannot be read, and stays paused', { timeout: 120_000 }, async (t) => {
  if (!findChrome()) return t.skip('Chrome required');
  const track = cleanupAfter(t);
  const { base, store } = await startFixture(track, [{ id: 'dec', albumName: 'Decembers', filters: { cities: ['Port Alder'], months: [12] } }]);
  // What the store does with a rule from a damaged file.
  store.state.jobs[0].filters.months = ['December'];
  Object.assign(store.state.jobs[0], { enabled: false, scheduleQuarantined: true, scheduleConfirmation: null });
  const page = await track(await launchChrome()).newPage();
  const text = (selector) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`);
  await page.navigate(`${base}/albums.html`);
  await page.waitFor('document.querySelectorAll(".job-row").length === 1 && !document.querySelector("#refreshButton").disabled');
  assert.match(await text('#job-dec .job-title'), /Needs review/);
  assert.equal(await text('#job-dec .job-query'), 'City / Neighborhood: Port Alder | Every year: months unreadable');
  assert.match(await text('#job-dec .job-failed'), /^Not updated since \w+ \d+\. The months/);
  assert.ok((await text('#job-dec .job-failed')).endsWith(UNREADABLE));
  for (const index of [0, 1]) {
    await page.evaluate(`document.querySelector('#toast').textContent = ''; document.querySelectorAll('#job-dec .job-controls button')[${index}].click()`);
    await page.waitFor(`document.querySelector('#toast').textContent === ${JSON.stringify(UNREADABLE)} && !document.querySelector('#refreshButton').disabled`);
  }
  assert.equal((await store.getJob('dec')).enabled, false);
});
