import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildInterestingPhotoContext,
  buildInterestingPhotoPrompt,
} from '../../src/voice/interestingPhoto.mjs';
import { cleanProseAnswer } from '../../src/voice/prose.mjs';

test('builds useful prompt context from asset metadata', () => {
  const context = buildInterestingPhotoContext({
    id: 'asset-1',
    originalFileName: 'IMG_1234.JPG',
    exifInfo: {
      city: 'Kanda-awajicho',
      state: 'Tokyo',
      country: 'Japan',
      dateTimeOriginal: '2024-03-08T14:20:00+09:00',
    },
  });

  assert.deepEqual(context, {
    dateTaken: 'March 8, 2024',
    location: 'Tokyo, Japan',
    originalFileName: 'IMG_1234.JPG',
  });
});

test('a custom template still receives the photo context block', () => {
  const prompt = buildInterestingPhotoPrompt(
    { localDateTime: '2024-01-05T12:00:00.000Z', locationLabel: 'Wyoming, USA' },
    'Focus on the people, not the place.\n\n{context}\n\nOne warm sentence.',
  );

  assert.match(prompt, /^Focus on the people, not the place\./);
  assert.match(prompt, /Date taken: January 5, 2024/);
  assert.match(prompt, /Location: Wyoming, USA/);
  assert.match(prompt, /One warm sentence\.$/);
});

test('interesting photo prompt asks for a concise grounded interesting answer', () => {
  const prompt = buildInterestingPhotoPrompt({
    localDateTime: '2024-01-05T12:00:00.000Z',
    locationLabel: 'Wyoming, USA',
  });

  assert.match(prompt, /less than 120 words/);
  assert.match(prompt, /interesting fact, quirk/);
  assert.match(prompt, /Preferably you can allude to something in the image/);
  assert.match(prompt, /Do not invent certainty/);
  assert.match(prompt, /Date taken: January 5, 2024/);
  assert.match(prompt, /Location: Wyoming, USA/);
});

test('cleans provider answer for display and speech', () => {
  assert.equal(cleanProseAnswer('  "A cool thing\\nabout this photo."  '), 'A cool thing about this photo.');
});

test('the Interesting prompt gets the local date where the photo was taken', () => {
  const westEvening = {
    localDateTime: '2026-12-31T19:30:00.000Z',
    fileCreatedAt: '2027-01-01T03:30:00.000Z',
    exifInfo: { dateTimeOriginal: '2027-01-01T03:30:00.000Z' },
  };
  assert.equal(buildInterestingPhotoContext(westEvening).dateTaken, 'December 31, 2026');
  assert.equal(
    buildInterestingPhotoContext({
      localDateTime: '2026-01-01T00:30:00.000Z',
      exifInfo: { dateTimeOriginal: '2025-12-31T15:30:00.000Z' },
    }).dateTaken,
    'January 1, 2026',
  );
  assert.equal(
    buildInterestingPhotoContext({
      localDateTime: '2026-06-15T23:30:00.000Z',
      exifInfo: { dateTimeOriginal: '2026-06-15T23:30:00.000Z' },
    }).dateTaken,
    'June 15, 2026',
  );
  // Missing or invalid localDateTime: dateTimeOriginal, then fileCreatedAt.
  assert.equal(buildInterestingPhotoContext({ ...westEvening, localDateTime: null }).dateTaken, 'January 1, 2027');
  assert.equal(buildInterestingPhotoContext({ ...westEvening, localDateTime: '2026-13-01T00:00:00Z' }).dateTaken, 'January 1, 2027');
  assert.equal(buildInterestingPhotoContext({ ...westEvening, localDateTime: '2026-12-31T24:30:00Z' }).dateTaken, 'January 1, 2027');
  assert.equal(
    buildInterestingPhotoContext({ localDateTime: 'bad', exifInfo: {}, fileCreatedAt: '2025-03-04T05:06:07.000Z' }).dateTaken,
    'March 4, 2025',
  );
});
