import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseShowSearchQuery,
  PhotoShowSearchError,
  searchShowPhotos,
  validateShowSearchRequest,
} from '../../src/voice/photoShowSearch.mjs';

test('parses a single person, place, and year', () => {
  assert.deepEqual(parseShowSearchQuery('show David in Paris in 2025'), {
    dateLabel: '2025',
    dateRange: {
      takenAfter: '2025-01-01T00:00:00.000Z',
      takenBefore: '2026-01-01T00:00:00.000Z',
    },
    personName: 'David',
    place: 'Paris',
  });
});

test('parses a single person, place, month, and year', () => {
  assert.deepEqual(parseShowSearchQuery('show David in Mexico City in September 2025'), {
    dateLabel: 'September 2025',
    dateRange: {
      takenAfter: '2025-09-01T00:00:00.000Z',
      takenBefore: '2025-10-01T00:00:00.000Z',
    },
    personName: 'David',
    place: 'Mexico City',
  });
});

test('parses abbreviated month and year ranges', () => {
  assert.deepEqual(parseShowSearchQuery('show David in Mexico City in Sept 2025'), {
    dateLabel: 'Sept 2025',
    dateRange: {
      takenAfter: '2025-09-01T00:00:00.000Z',
      takenBefore: '2025-10-01T00:00:00.000Z',
    },
    personName: 'David',
    place: 'Mexico City',
  });
});

test('validates show search requests', () => {
  assert.deepEqual(validateShowSearchRequest({ query: ' David ', limit: 100 }), {
    value: {
      frameEligibleOnly: true,
      limit: 50,
      query: 'David',
    },
  });
  assert.deepEqual(validateShowSearchRequest({ query: '' }), {
    error: 'Search query is required.',
  });
});

function photo(id, fileCreatedAt, localDateTime = fileCreatedAt) {
  return { id, type: 'IMAGE', fileCreatedAt, localDateTime, exifInfo: { city: 'Paris', dateTimeOriginal: fileCreatedAt } };
}

// Supply rows in page or draw order. Like Immich, filter on the instant
// (inclusive at both ends) before applying the page offset or sample size.
function fixtureImmich(metadata, { smart = [], draw = (rows) => rows } = {}) {
  const calls = [];
  function search(method, rows, body) {
    calls.push([method, body]);
    const filtered = rows.filter(({ fileCreatedAt }) =>
      (!body.takenAfter || Date.parse(fileCreatedAt) >= Date.parse(body.takenAfter)) &&
      (!body.takenBefore || Date.parse(fileCreatedAt) <= Date.parse(body.takenBefore)));
    if (method === 'searchRandom') return draw(filtered, calls.length).slice(0, body.size);
    const end = body.page * body.size;
    const items = filtered.slice(end - body.size, end);
    const nextPage = end < filtered.length ? String(body.page + 1) : null;
    return { assets: { items, nextPage } };
  }
  return {
    calls,
    async listTags() {
      return [{ id: 'eligible-tag-id', value: 'frame/eligible' }];
    },
    async searchPeople(name) {
      calls.push(['searchPeople', name]);
      return [{ id: 'person-david', name: 'David' }];
    },
    async searchMetadata(body) { return search('searchMetadata', metadata, body); },
    async searchSmart(body) { return search('searchSmart', smart, body); },
    async searchRandom(body) { return search('searchRandom', metadata, body); },
  };
}

const midyear = '2025-06-15T12:00:00Z';

test('searches frame eligible photos for one resolved person', async () => {
  const immich = fixtureImmich([
    photo('asset-1', midyear),
    { ...photo('asset-2', midyear), exifInfo: undefined, city: 'Paris' },
  ]);
  const response = await searchShowPhotos({
    immich,
    limit: 20,
    query: 'David in Paris in 2025',
  });

  assert.equal(response.displayTitle, 'David in Paris in 2025');
  assert.equal(response.assets.length, 2);
  const { calls } = immich;
  assert.deepEqual(calls[0], ['searchPeople', 'David']);
  assert.equal(calls[1][0], 'searchMetadata');
  assert.deepEqual(calls[1][1].personIds, ['person-david']);
  assert.deepEqual(calls[1][1].tagIds, ['eligible-tag-id']);
  assert.equal(calls[1][1].city, 'Paris');
  assert.equal(calls[1][1].takenAfter, '2024-12-31T10:00:00.000Z');
  assert.equal(calls[1][1].takenBefore, '2026-01-01T13:59:59.999Z');
  assert.equal(calls.length, 2);
});

test('falls back to smart search after nonmatching metadata place results', async () => {
  const immich = fixtureImmich([
    { ...photo('asset-kyoto', midyear), exifInfo: { city: 'Kyoto' } },
  ], { smart: [photo('asset-paris', midyear)] });
  const response = await searchShowPhotos({ immich, query: 'photos in Paris in 2025' });

  assert.deepEqual(response.assets.map((asset) => asset.id), ['asset-paris']);
  assert.deepEqual(immich.calls.map(([method]) => method), ['searchMetadata', 'searchSmart']);
});

test('matches accented place names after normalization', async () => {
  const immich = fixtureImmich([
    { ...photo('asset-zurich', midyear), exifInfo: { city: 'Zürich' } },
  ]);
  const response = await searchShowPhotos({ immich, query: 'photos in Zürich in 2025' });

  assert.equal(response.criteria.place, 'Zurich');
  assert.deepEqual(response.assets.map((asset) => asset.id), ['asset-zurich']);
  assert.equal(immich.calls.length, 1);
});

test('rejects nonmatching place results returned by Immich smart search', async () => {
  const immich = fixtureImmich([], {
    smart: [{ ...photo('asset-windsor', midyear), exifInfo: { city: 'Windsor' } }],
  });
  const response = await searchShowPhotos({ immich, query: 'photos in Paris in 2025' });
  assert.deepEqual(response.assets, []);
  assert.deepEqual(immich.calls.map(([method]) => method), ['searchMetadata', 'searchSmart']);
});

test('fails when a person search is ambiguous', async () => {
  const immich = {
    async listTags() {
      return [{ id: 'eligible-tag-id', value: 'frame/eligible' }];
    },
    async searchPeople() {
      return [
        { id: 'person-1', name: 'David' },
        { id: 'person-2', name: 'David' },
      ];
    },
  };

  await assert.rejects(
    () => searchShowPhotos({ immich, query: 'David in Paris' }),
    (error) =>
      error instanceof PhotoShowSearchError &&
      error.status === 409 &&
      error.code === 'person_ambiguous',
  );
});

const california = photo('california', '2027-01-01T03:30:00Z', '2026-12-31T19:30:00Z');

test('a California New Year’s Eve photo belongs to December and its local year only', async () => {
  const immich = fixtureImmich([california]);
  for (const [period, included] of [['December 2026', true], ['2026', true], ['January 2027', false], ['2027', false]]) {
    const result = await searchShowPhotos({ immich, query: `show me photos from ${period}` });
    assert.deepEqual(result.assets, included ? [california] : [], period);
  }
  assert.equal(immich.calls.length, 4);
  assert.equal(immich.calls[0][1].takenAfter, '2026-11-30T10:00:00.000Z');
  assert.equal(immich.calls[0][1].takenBefore, '2027-01-01T13:59:59.999Z');
});

test('an early morning east of UTC crosses a leap day into March and keeps the public criteria', async () => {
  const morning = photo('morning', '2024-02-29T17:15:00Z', '2024-03-01T02:15:00Z');
  const immich = fixtureImmich([morning]);
  const march = await searchShowPhotos({ immich, query: 'show me photos from March 2024' });
  assert.deepEqual(march.assets, [morning]);
  assert.deepEqual(march.criteria.dateRange, {
    takenAfter: '2024-03-01T00:00:00.000Z',
    takenBefore: '2024-04-01T00:00:00.000Z',
  });
  const feb = await searchShowPhotos({ immich, query: 'show me photos from Feb 2024' });
  assert.deepEqual(feb.assets, []);
});

test('the very first and last local instants at UTC+14 and UTC-12 count once across New Year', async () => {
  const immich = fixtureImmich([
    photo('east-last', '2026-12-31T09:59:59.999Z', '2026-12-31T23:59:59.999Z'),
    photo('east-first', '2026-12-31T10:00:00Z', '2027-01-01T00:00:00Z'),
    photo('west-last', '2027-01-01T11:59:59.999Z', '2026-12-31T23:59:59.999Z'),
    photo('west-first', '2027-01-01T12:00:00Z', '2027-01-01T00:00:00Z'),
    photo('no-zone', '2027-01-01T00:00:00Z'),
  ]);
  for (const period of ['December 2026', '2026', 'January 2027', '2027']) {
    const result = await searchShowPhotos({ immich, query: `show me photos from ${period}` });
    const expected = period.endsWith('2026') ? ['east-last', 'west-last'] : ['east-first', 'no-zone', 'west-first'];
    assert.deepEqual(result.assets.map(({ id }) => id).sort(), expected, period);
  }
});

test('missing or invalid local capture times fall through to EXIF, then file creation', async () => {
  const inside = '2026-12-31T22:00:00Z';
  const outside = '2027-01-01T01:00:00Z';
  const immich = fixtureImmich([
    { ...photo('missing', outside, null), exifInfo: { dateTimeOriginal: inside } },
    { ...photo('invalid', inside, '2026-12-31T24:30:00Z'), exifInfo: { dateTimeOriginal: outside } },
    { ...photo('file', inside, '2027-02-30T01:00:00Z'), exifInfo: { dateTimeOriginal: 'invalid' } },
    { ...photo('no-exif', outside), localDateTime: undefined, exifInfo: undefined },
  ]);
  const result = await searchShowPhotos({ immich, query: 'show me photos from 2026' });
  assert.deepEqual(result.assets.map(({ id }) => id).sort(), ['file', 'missing']);
});

function burst(count, inside) {
  return Array.from({ length: count }, (_, i) => inside
    ? photo(`in-${i}`, '2026-12-10T18:00:00Z')
    : photo(`out-${i}`, '2027-01-01T01:00:00Z'));
}

function assertDecemberCount(response, count) {
  assert.equal(response.assets.length, count);
  assert.equal(new Set(response.assets.map(({ id }) => id)).size, count);
  assert.ok(response.assets.every(({ localDateTime }) => localDateTime.startsWith('2026-12')));
  assert.match(response.spokenSummary, new RegExp(`^Showing ${count} photos `));
}

for (const method of ['searchMetadata', 'searchSmart']) {
  test(`${method} skips an entire page outside the month and fills from later matches`, async () => {
    const rows = [...burst(40, false), ...burst(40, true)];
    const immich = method === 'searchMetadata' ? fixtureImmich(rows) : fixtureImmich(burst(1, false), { smart: rows });
    const result = await searchShowPhotos({ immich, query: 'show David in Paris in December 2026' });
    assertDecemberCount(result, 20);
    const searches = immich.calls.filter(([name]) => name === method);
    assert.deepEqual(searches.map(([, body]) => body.page), [1, 2]);
    for (const [, body] of searches) {
      assert.deepEqual(body.tagIds, ['eligible-tag-id']);
      assert.deepEqual(body.personIds, ['person-david']);
      assert.equal(body.city ?? body.query, 'Paris');
      assert.equal(body.size, 40);
      assert.equal(body.takenAfter, '2026-11-30T10:00:00.000Z');
      assert.equal(body.takenBefore, '2027-01-01T13:59:59.999Z');
    }
    if (method === 'searchMetadata') assert.ok(!immich.calls.some(([name]) => name === 'searchSmart'));
  });
}

test('smart search stops at the first 40 local photos even when only one matches the place', async () => {
  const smart = burst(500, true).map((asset, index) =>
    index % 40 === 0 ? { ...asset, state: 'California' } : asset);
  smart.splice(3, 0, ...burst(1, false));
  const immich = fixtureImmich([], { smart });
  const result = await searchShowPhotos({ immich, query: 'show me photos in California from December 2026' });

  assert.deepEqual(immich.calls.map(([method]) => method), ['searchMetadata', 'searchSmart', 'searchSmart']);
  assert.deepEqual(result.assets.map(({ id }) => id), ['in-0']);
});

test('city search refills all 40 local candidates before shuffling for 20 photos', async (t) => {
  const immich = fixtureImmich([...burst(19, false), ...burst(200, true)]);
  // Move the last candidate to the front and leave the rest in order.
  const random = t.mock.method(Math, 'random', () => 0.9999);
  random.mock.mockImplementationOnce(() => 0);
  const result = await searchShowPhotos({ immich, query: 'show me photos in Paris from December 2026' });

  assertDecemberCount(result, 20);
  assert.equal(result.assets[0].id, 'in-39');
  assert.deepEqual(immich.calls.map(([, body]) => body.page), [1, 2]);
});

test('a second full-window random draw fills the request without counting repeated IDs twice', async () => {
  const immich = fixtureImmich([...burst(35, false), ...burst(40, true)], {
    draw: (rows, call) => call === 1 ? rows : rows.reverse(),
  });
  const result = await searchShowPhotos({ immich, query: 'show me photos from December 2026' });
  assertDecemberCount(result, 20);
  assert.deepEqual(immich.calls.map(([method]) => method), ['searchRandom', 'searchRandom']);
  const [[, first], [, second]] = immich.calls;
  assert.deepEqual(second, { ...first, size: 50 });
});

test('repeated random samples still yield all 50 distinct matches across metadata pages', async () => {
  const immich = fixtureImmich([...burst(45, false), ...burst(50, true)]);
  const result = await searchShowPhotos({ immich, query: 'show David from December 2026', limit: 50 });
  assertDecemberCount(result, 50);
  const searches = immich.calls.slice(1);
  assert.deepEqual(searches.map(([method]) => method), ['searchRandom', 'searchRandom', 'searchMetadata', 'searchMetadata']);
  for (const [, body] of searches) {
    assert.equal(body.size, 50);
    assert.deepEqual(body.personIds, ['person-david']);
    assert.deepEqual(body.tagIds, ['eligible-tag-id']);
    assert.equal(body.visibility, 'timeline');
  }
});

test('a burst after midnight cannot hide matches at either end of the month behind the page cap', async () => {
  const first = photo('first', '2026-11-30T10:00:00Z', '2026-12-01T00:00:00Z');
  const last = photo('last', '2026-12-31T23:59:59.999Z');
  const immich = fixtureImmich([...burst(50, false), last, first]);
  const response = await searchShowPhotos({ immich, query: 'show me photos in Paris from December 2026', limit: 2 });
  assert.deepEqual(response.assets.map(({ id }) => id).sort(), ['first', 'last']);
  assert.equal(immich.calls.length, 11);
});

test('a burst east of UTC cannot cause unlimited page reads or hide the middle of the month', async () => {
  for (const place of ['', ' in Paris']) {
    const outside = burst(510, false).map((asset) => ({ ...asset, fileCreatedAt: '2026-12-31T23:00:00Z' }));
    const immich = fixtureImmich([...outside, ...burst(40, true)]);
    const response = await searchShowPhotos({ immich, query: `show me photos${place} from December 2026` });
    assertDecemberCount(response, 20);
    assert.equal(immich.calls.length, place ? 12 : 14);
    assert.equal(immich.calls.at(-1)[1].takenBefore, '2026-12-31T09:59:59.999Z');
  }
});

test('a year search stops at the request cap even if neither place search finds a local match', async () => {
  const outside = burst(401, false).map((asset) => ({ ...asset, fileCreatedAt: '2026-12-31T23:00:00Z' }));
  const immich = fixtureImmich(outside, { smart: outside });
  const result = await searchShowPhotos({ immich, query: 'show me photos in Paris from 2026' });
  assert.deepEqual(result.assets, []);
  for (const method of ['searchMetadata', 'searchSmart']) {
    const searches = immich.calls.filter(([name]) => name === method);
    assert.equal(searches.length, 12);
    assert.equal(searches.at(-1)[1].takenAfter, '2026-01-01T14:00:00.000Z');
  }
});

test('an incomplete newest-first scan does not displace a full random sample', async () => {
  const recent = burst(500, true);
  const older = Array.from({ length: 50 }, (_, i) => photo(`older-${i}`, '2026-12-02T12:00:00Z'));
  const immich = fixtureImmich([...burst(50, false), ...recent, ...older], {
    draw: (rows, call) => call < 3 ? rows : rows.reverse(),
  });
  const response = await searchShowPhotos({ immich, query: 'show me photos from December 2026' });
  assertDecemberCount(response, 20);
  assert.ok(response.assets.every(({ id }) => id.startsWith('older-')));
  assert.equal(immich.calls.at(-1)[0], 'searchRandom');
  assert.equal(immich.calls.length, 13);
});

test('repeated rows on older Immich pages count once and a short city result still wins over smart search', async () => {
  const immich = fixtureImmich([...burst(5, false), california, california, ...burst(1, true)], {
    smart: burst(4, true),
  });
  const result = await searchShowPhotos({ immich, query: 'show me photos in Paris from December 2026', limit: 3 });
  assert.deepEqual(result.assets.map(({ id }) => id).sort(), ['california', 'in-0']);
  assert.deepEqual(immich.calls.map(([name]) => name), ['searchMetadata', 'searchMetadata']);
});

test('undated random and place searches keep their single request and accept photos without dates', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => ({ type: 'IMAGE', id: String(i), city: 'Paris' }));
  for (const place of ['', ' in Paris']) {
    const immich = fixtureImmich(rows);
    const response = await searchShowPhotos({ immich, query: `show David${place}`, limit: 2 });
    assert.equal(response.assets.length, 2);
    assert.equal(immich.calls.length, 2);
    const [method, body] = immich.calls[1];
    assert.equal(method, place ? 'searchMetadata' : 'searchRandom');
    assert.equal(body.size, place ? 4 : 2);
    assert.equal(body.takenAfter, undefined);
    assert.equal(body.takenBefore, undefined);
  }
});
