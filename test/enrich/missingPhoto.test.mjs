import test from 'node:test';
import assert from 'node:assert/strict';

import { ImmichClient } from '../../src/immich.mjs';
import { UnclearPhotoAnswerError, readPhoto, reportsPhotoMissing } from '../../src/enrich/missingPhoto.mjs';

// The real client against scripted answers. Bodies as in Immich's public
// source: utils/access.ts (requireAccess) and the framework's answer for a
// route that does not exist, which maintenance mode gives for every photo.
const ID = '00000000-0000-0000-0000-000000000001';
const refused = (extra = {}) => [400, { message: 'Not found or no asset.read access', ...extra }];
const noRoute = [404, { message: `Cannot GET /api/assets/${ID}` }];
const photo = [200, { id: ID, type: 'IMAGE', tags: [] }];
const lists = (items) => [200, { assets: { count: items.length, items, nextPage: null } }];
const healthy = lists([{ id: 'another-photo' }]);

function immich({ photos, search = [healthy] }) {
  const calls = [];
  const next = (answers) => (answers.length > 1 ? answers.shift() : answers[0]);
  const client = new ImmichClient({
    baseUrl: 'http://immich.invalid',
    apiKey: 'synthetic',
    fetchImpl: async (url, { method }) => {
      const path = new URL(url).pathname;
      calls.push(`${method} ${path}`);
      const answer = next(path === '/api/search/metadata' ? search : photos);
      if (answer instanceof Error) throw answer;
      const [status, body] = answer;
      return new Response(typeof body === 'string' || body === null ? body : JSON.stringify(body), { status });
    },
  });
  return { client, calls };
}

const read = `GET /api/assets/${ID}`;
const check = 'POST /api/search/metadata';

test('a photo Immich shows needs one request', async () => {
  const { client, calls } = immich({ photos: [photo] });
  assert.equal((await readPhoto(client, ID)).asset.id, ID);
  assert.deepEqual(calls, [read]);
});

test('a missing photo counts while Immich lists other photos', async () => {
  for (const answer of [
    refused(), // 4.0
    refused({ error: 'Bad Request', statusCode: 400, correlationId: 'x' }), // 2.7 and 3.4
    [404, { message: 'Not Found' }],
  ]) {
    const { client, calls } = immich({ photos: [answer] });
    assert.equal((await readPhoto(client, ID)).missing, true);
    assert.deepEqual(calls, [read, check, read]);
  }
});

test('a missing photo does not count while Immich does not answer normally', async () => {
  for (const [search, reason] of [
    [noRoute, /Cannot GET/], // maintenance mode, or a proxy without its backend
    [[503, 'upstream unavailable'], /status 503/],
    [[401, { message: 'Invalid API key' }], /Invalid API key/],
    [new TypeError('fetch failed'), /fetch failed/],
    [[200, '<html>starting up</html>'], /JSON|Unexpected/i],
    [[200, []], /unexpected answer/],
    [lists([]), /lists no photos/],
    [lists([null]), /lists no photos/],
    [lists([{ id: '' }]), /lists no photos/],
  ]) {
    const { client } = immich({ photos: [noRoute], search: [search] });
    await assert.rejects(readPhoto(client, ID), (error) => {
      assert.ok(error instanceof UnclearPhotoAnswerError);
      assert.match(error.message, reason);
      assert.match(error.message, /^Immich reported a photo as missing, but is not answering normally right now/);
      return true;
    });
  }
});

test('only an answer given after the check decides', async () => {
  // Immich came back between the first answer and the check.
  const back = immich({ photos: [noRoute, photo] });
  assert.equal((await readPhoto(back.client, ID)).asset.id, ID);
  // It went away again right after the check.
  const gone = immich({ photos: [noRoute, [502, 'bad gateway']] });
  await assert.rejects(readPhoto(gone.client, ID), UnclearPhotoAnswerError);
});

test('a 404 that is not about the photo decides nothing, even while the search works', async () => {
  const message = `Cannot GET /api/assets/${ID}`;
  for (const [answer, reason] of [
    [noRoute, /Cannot GET/],
    [[404, { message, error: 'Not Found', statusCode: 404 }], /Cannot GET/],
    [[404, { code: 404, message }], /Cannot GET/],
    [[404, message], /status 404/],
    [[404, '<h1>404 Not Found</h1>'], /status 404/], // a proxy's error page
    [[404, null], /status 404/],
    [[404, { message: 'no Route matched with those values' }], /no Route matched/],
  ]) {
    for (const first of [answer, refused()]) {
      const { client, calls } = immich({ photos: [first, answer] });
      await assert.rejects(readPhoto(client, ID), (error) => error instanceof UnclearPhotoAnswerError && reason.test(error.message));
      assert.deepEqual(calls, [read, check, read]);
    }
  }
});

test('an answer without the details of the photo is not taken for the photo', async () => {
  for (const answer of [
    [204, null], // the client makes a bare { id } of it
    [200, {}],
    [200, []],
    [200, { id: ID, error: 'unavailable' }],
    [200, { id: 'another-photo', type: 'IMAGE', tags: [] }],
  ]) {
    for (const before of [[], [noRoute]]) {
      const { client } = immich({ photos: [...before, answer] });
      await assert.rejects(readPhoto(client, ID), {
        name: 'UnclearPhotoAnswerError',
        message: 'Immich answered without the details of a photo. The photo stays queued.',
      });
    }
  }
});

test('other refusals are not a missing photo', async () => {
  for (const [answer, status] of [
    [[400, { message: ['id must be a UUID'] }], 400],
    [[400, { message: 'Not found or no asset.update access' }], 400],
    [[403, { message: 'Missing required permission: asset.read' }], 403],
    [[500, { message: 'Internal server error' }], 500],
  ]) {
    const { client, calls } = immich({ photos: [answer] });
    await assert.rejects(readPhoto(client, ID), (error) => error.name === 'ImmichApiError' && error.status === status);
    assert.deepEqual(calls, [read]);
  }
});

test('only the read of a photo reports it as missing, whatever the message of another request says', async () => {
  const other = '00000000-0000-0000-0000-000000000002';
  const reports = async (answer, request, assetId = ID) => {
    const { client } = immich({ photos: [answer] });
    const error = await request(client).then(() => assert.fail('the request succeeded'), (failure) => failure);
    return reportsPhotoMissing(error, assetId);
  };
  const readIt = (client) => client.getAsset(ID);
  for (const answer of [refused(), noRoute, [404, '<html>Not Found</html>']]) assert.equal(await reports(answer, readIt), true);
  assert.equal(await reports(refused(), readIt, other), false);
  assert.equal(await reports([403, { message: 'Missing required permission: asset.read' }], readIt), false);
  assert.equal(await reports(new Error('connection refused'), readIt), false);
  for (const request of [
    (client) => client.listTags(),
    (client) => client.untagAssets({ tagId: 'tag', assetIds: [ID] }),
    (client) => client.tagAssetsBulk({ assetIds: [ID], tagIds: ['tag'] }),
  ]) assert.equal(await reports(noRoute, request), false);
});
