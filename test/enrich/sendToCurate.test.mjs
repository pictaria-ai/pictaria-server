import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { Repository } from '../../src/enrich/repository.mjs';
import { createEnrichRoutes } from '../../src/routes/enrich.mjs';

// "Send to Curate" through its route, with a real repository and a fake
// Immich that serves `library` (newest first) in pages of the asked size.
async function withRoute(library, work) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-send-'));
  const repo = new Repository(join(dir, 'metadata.sqlite'));
  repo.initSchema();
  const immich = {
    async searchMetadata({ page, size, city }) {
      const photos = library.filter((photo) => city === undefined || photo.city === city);
      const start = (page - 1) * size;
      const items = photos.slice(start, start + size).map(({ id }) => ({
        id, type: 'IMAGE', originalPath: `/photos/${id}.jpg`, fileCreatedAt: '2026-06-15T12:00:00.000Z',
      }));
      return { assets: { items, nextPage: start + size < photos.length ? String(page + 1) : null } };
    },
  };
  const handler = createEnrichRoutes({
    review: {}, taxonomy: {}, captionWriteback: {}, referee: null, requireImmich: () => true,
    config: { enrichEnabled: false }, immich, repo,
    enrichRunner: { isBusy: () => false, isRunning: () => false },
  });
  const send = async (filters = { personIds: ['p1'] }) => {
    const request = Readable.from([Buffer.from(JSON.stringify({ filters }))]);
    request.method = 'POST';
    request.headers = { 'content-type': 'application/json' };
    const out = {};
    await handler(request, {
      writeHead(status) { out.status = status; },
      end(payload) { out.body = JSON.parse(payload); },
    }, new URL('http://x/api/review/send'));
    return out;
  };
  try {
    await work({ repo, send });
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const photos = (count, fields = {}) => Array.from({ length: count }, (_, i) => ({ id: `${fields.city ?? 'photo'}-${i}`, ...fields }));
const listed = (repo, library) => repo.reviewListMembership(library.map((photo) => photo.id)).size;

test('sending a slice again continues with the photos that are not on the review list yet', async () => {
  for (const [count, sends] of [
    [1500, [[1000, 0, true], [500, 1000, false], [0, 1500, false]]],
    [2000, [[1000, 0, true], [1000, 1000, false]]],
    [2500, [[1000, 0, true], [1000, 1000, true], [500, 2000, false]]],
  ]) {
    const library = photos(count);
    await withRoute(library, async ({ repo, send }) => {
      let total = 0;
      for (const [added, alreadyListed, truncated] of sends) {
        const { status, body } = await send();
        assert.equal(status, 200);
        assert.deepEqual(body, { total: added + alreadyListed, added, alreadyListed, truncated }, `${count} photos`);
        total += added;
        assert.equal(listed(repo, library), total);
      }
      assert.equal(total, count);
    });
  }
});

test('a location group sent again continues in its next city', async () => {
  const library = [...photos(700, { city: 'Kyoto' }), ...photos(700, { city: 'Osaka' })];
  await withRoute(library, async ({ repo, send }) => {
    const filters = { cities: ['Kyoto', 'Osaka'] };
    assert.deepEqual((await send(filters)).body, { total: 1000, added: 1000, alreadyListed: 0, truncated: true });
    assert.deepEqual((await send(filters)).body, { total: 1400, added: 400, alreadyListed: 1000, truncated: false });
    assert.equal(listed(repo, library), 1400);
  });
});

test('sending again still brings back a listed photo that was marked missing', async () => {
  const library = photos(3);
  await withRoute(library, async ({ repo, send }) => {
    await send();
    repo.markAssetsMissing(['photo-1']);
    const missing = () => repo.db.prepare('SELECT asset_id FROM assets WHERE missing_since IS NOT NULL').all().map((row) => row.asset_id);
    assert.deepEqual(missing(), ['photo-1']);
    assert.deepEqual((await send()).body, { total: 3, added: 0, alreadyListed: 3, truncated: false });
    assert.deepEqual(missing(), []);
  });
});

test('a slice that matches no photo is still refused', async () => {
  await withRoute([], async ({ send }) => {
    const { status, body } = await send();
    assert.equal(status, 400);
    assert.equal(body.error.code, 'empty_slice');
  });
});
