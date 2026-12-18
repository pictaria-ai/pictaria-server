import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPhotoAnswers, buildWhenAnswer, buildWhereAnswer, formatPlace, parseDateParts } from '../../src/voice/photoAnswers.mjs';

test('formats US places as city, state', () => {
  assert.equal(
    buildWhereAnswer({
      city: 'Denver',
      state: 'Colorado',
      country: 'United States',
    }).text,
    'This was taken in Denver, Colorado.',
  );
});

test('normalizes US state abbreviations to full state names', () => {
  assert.equal(
    buildWhereAnswer({
      city: 'Jackson',
      state: 'WY',
      country: 'United States',
    }).text,
    'This was taken in Jackson, Wyoming.',
  );
});

test('formats non-US places as city, country', () => {
  assert.equal(
    buildWhereAnswer({
      city: 'Kyoto',
      country: 'Japan',
    }).text,
    'This was taken in Kyoto, Japan.',
  );
});

test('promotes known non-US parent display places', () => {
  assert.equal(
    buildWhereAnswer({
      city: 'Kanda-awajicho',
      state: 'Tokyo',
      country: 'Japan',
    }).text,
    'This was taken in Tokyo, Japan.',
  );
  assert.equal(
    buildWhereAnswer({
      city: 'Roma Norte',
      state: 'Mexico City',
      country: 'Mexico',
    }).text,
    'This was taken in Mexico City, Mexico.',
  );
  assert.equal(
    buildWhereAnswer({
      city: 'Quinze-Vingts',
      state: 'Île-de-France',
      country: 'France',
    }).text,
    'This was taken in Paris, France.',
  );
});

test('uses partial location metadata', () => {
  assert.equal(formatPlace({ city: '', state: '', country: 'Japan' }), 'Japan');
  assert.equal(formatPlace({ city: '', state: 'Colorado', country: '' }), 'Colorado');
});

test('uses enriched location label when specific raw location fields are unavailable', () => {
  assert.equal(
    buildWhereAnswer({
      locationLabel: 'Wyoming, USA',
      exifInfo: {
        country: 'United States of America',
      },
    }).text,
    'This was taken in Wyoming, USA.',
  );
});

test('prefers computed display location over legacy labels when raw fields are available', () => {
  assert.equal(
    buildWhereAnswer({
      locationLabel: 'Kanda-awajicho, Japan',
      exifInfo: {
        city: 'Kanda-awajicho',
        state: 'Tokyo',
        country: 'Japan',
      },
    }).text,
    'This was taken in Tokyo, Japan.',
  );
});

test('returns missing metadata response for location without metadata', () => {
  assert.equal(buildWhereAnswer({}).text, "This photo doesn't have that metadata.");
});

test('formats date without time of day', () => {
  assert.equal(
    buildWhenAnswer({
      exifInfo: {
        dateTimeOriginal: '2023-04-12T17:42:00-06:00',
      },
    }).text,
    'This was taken on April 12, 2023.',
  );
});

test('supports Immich localDateTime date fallback', () => {
  assert.equal(
    buildPhotoAnswers({
      localDateTime: '2024-01-05T12:00:00.000Z',
    }).when.text,
    'This was taken on January 5, 2024.',
  );
});

test('returns missing metadata response for date without metadata', () => {
  assert.equal(buildWhenAnswer({}).text, "This photo doesn't have that metadata.");
});

test('parses date parts defensively', () => {
  assert.deepEqual(parseDateParts('2024-02-29T12:00:00Z'), { year: 2024, month: 2, day: 29 });
  assert.equal(parseDateParts('2023-02-29T12:00:00Z'), null);
  assert.equal(parseDateParts('not-a-date'), null);
});

// Immich's GET /assets/:id: localDateTime is the wall-clock time where the
// photo was taken, written as UTC; exifInfo.dateTimeOriginal and
// fileCreatedAt are the instant.
const WEST_EVENING = {
  localDateTime: '2026-12-31T19:30:00.000Z',
  fileCreatedAt: '2027-01-01T03:30:00.000Z',
  exifInfo: { dateTimeOriginal: '2027-01-01T03:30:00.000Z' },
};
const EAST_MORNING = {
  localDateTime: '2026-01-01T00:30:00.000Z',
  fileCreatedAt: '2025-12-31T15:30:00.000Z',
  exifInfo: { dateTimeOriginal: '2025-12-31T15:30:00.000Z' },
};

test('"When was this taken?" answers with the local date where the photo was taken', () => {
  assert.equal(buildWhenAnswer(WEST_EVENING).text, 'This was taken on December 31, 2026.');
  assert.equal(buildWhenAnswer(EAST_MORNING).text, 'This was taken on January 1, 2026.');
  // No time zone in the file: Immich gives both fields the same value.
  assert.equal(
    buildWhenAnswer({
      localDateTime: '2026-06-15T23:30:00.000Z',
      exifInfo: { dateTimeOriginal: '2026-06-15T23:30:00.000Z' },
    }).text,
    'This was taken on June 15, 2026.',
  );
});

test('"When was this taken?" falls back to dateTimeOriginal, then fileCreatedAt', () => {
  // An impossible time (T24:30) is as invalid as an impossible date: the
  // same whole-timestamp check Insights applies, so both fall back alike.
  for (const localDateTime of [
    undefined, null, '', '2026-02-31T19:30:00.000Z', '2026-12-31T24:30:00Z', '2026-12-31T19:60:00Z', 'not a date',
  ]) {
    assert.equal(
      buildWhenAnswer({ ...WEST_EVENING, localDateTime }).text,
      'This was taken on January 1, 2027.',
      String(localDateTime),
    );
  }
  assert.equal(
    buildWhenAnswer({ localDateTime: 'not a date', exifInfo: {}, fileCreatedAt: '2025-03-04T05:06:07.000Z' }).text,
    'This was taken on March 4, 2025.',
  );
  assert.equal(
    buildWhenAnswer({ localDateTime: 'not a date', exifInfo: { dateTimeOriginal: 'x' } }).text,
    "This photo doesn't have that metadata.",
  );
});
