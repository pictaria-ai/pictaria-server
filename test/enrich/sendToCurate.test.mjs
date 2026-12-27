import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { Repository } from '../../src/enrich/repository.mjs';
import { createEnrichRoutes } from '../../src/routes/enrich.mjs';

// "Send to Curate" through its route, with a real repository and a fake
// Immich that serves `library` (newest first) in pages of the asked size, or
// in shorter ones when `pageLimit` is set.
async function withRoute(library, work, { pageLimit = Infinity } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-send-'));
  const repo = new Repository(join(dir, 'metadata.sqlite'));
  repo.initSchema();
  const immich = {
    async searchMetadata({ page, size, city }) {
      const photos = library.filter((photo) => city === undefined || photo.city === city);
      const length = Math.min(size, pageLimit);
      const start = (page - 1) * length;
      const items = photos.slice(start, start + length).map(({ id, takenAt = '2026-06-15T12:00:00.000Z' }) => ({
        id, type: 'IMAGE', originalPath: `/photos/${id}.jpg`, fileCreatedAt: takenAt,
      }));
      return { assets: { items, nextPage: start + length < photos.length ? String(page + 1) : null } };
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
    await work({ repo, send, immich });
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
        assert.deepEqual(body, { total: added + alreadyListed, added, alreadyListed, truncated, incomplete: false }, `${count} photos`);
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
    assert.deepEqual((await send(filters)).body, { total: 1000, added: 1000, alreadyListed: 0, truncated: true, incomplete: false });
    assert.deepEqual((await send(filters)).body, { total: 1400, added: 400, alreadyListed: 1000, truncated: false, incomplete: false });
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
    assert.deepEqual((await send()).body, { total: 3, added: 0, alreadyListed: 3, truncated: false, incomplete: false });
    assert.deepEqual(missing(), []);
  });
});

test('a listed photo that comes back does not count toward the cap', async () => {
  const library = photos(1001);
  await withRoute(library, async ({ repo, send }) => {
    repo.upsertAsset({ id: 'photo-1000' });
    repo.reviewListAdd(['photo-1000'], 'enrich');
    repo.markAssetsMissing(['photo-1000']);
    // Every photo is on the list after this send, so nothing is left to send.
    assert.deepEqual((await send()).body, { total: 1001, added: 1000, alreadyListed: 1, truncated: false, incomplete: false });
    assert.equal(listed(repo, library), 1001);
    assert.equal(repo.db.prepare('SELECT COUNT(*) AS n FROM assets WHERE missing_since IS NOT NULL').get().n, 0);
  });
});

test('sending again takes over a corrected capture time and keeps the metadata a search leaves out', async () => {
  const library = photos(2);
  await withRoute(library, async ({ repo, send }) => {
    await send();
    repo.upsertAsset({ id: 'photo-0', originalPath: '/photos/photo-0.jpg', fileCreatedAt: '2026-06-15T12:00:00.000Z', checksum: 'abc', width: 4000, height: 3000 });
    library[0].takenAt = '2026-06-15T12:10:00.000Z';
    assert.deepEqual((await send()).body, { total: 2, added: 0, alreadyListed: 2, truncated: false, incomplete: false });
    assert.deepEqual(
      { ...repo.db.prepare("SELECT file_created_at, checksum, width, height FROM assets WHERE asset_id = 'photo-0'").get() },
      { file_created_at: '2026-06-15T12:10:00.000Z', checksum: 'abc', width: 4000, height: 3000 },
    );
    // A change makes Curate read its photos again; an unchanged photo does not.
    const seen = (fileCreatedAt) => {
      const before = repo.generation;
      const changed = repo.changedAssets([{ id: 'photo-0', originalPath: '/photos/photo-0.jpg', fileCreatedAt }]);
      repo.refreshAssets(changed);
      return { changed: changed.length, reread: repo.generation > before };
    };
    assert.deepEqual(seen('2026-06-15T12:20:00.000Z'), { changed: 1, reread: true });
    assert.deepEqual(seen('2026-06-15T12:20:00.000Z'), { changed: 0, reread: false });
    assert.deepEqual(seen(null), { changed: 0, reread: false });
  });
});

test('a refused send changes nothing, not even a listed photo it read before', async () => {
  const library = photos(3);
  await withRoute(library, async ({ repo, send }) => {
    await send();
    repo.markAssetsMissing(['photo-1']);
    const stored = () => repo.db.prepare('SELECT * FROM assets ORDER BY asset_id').all().map((row) => ({ ...row }));
    const before = stored();
    library[0].takenAt = '2026-06-15T14:00:00.000Z';
    library.push({ id: 'photo-0' }); // page 4 repeats a photo of page 1
    await assert.rejects(send(), /repeated asset entries; nothing was resolved/);
    assert.deepEqual(stored(), before);
  }, { pageLimit: 1 });
});

test('a slow send does not put back what it read before a newer change', async () => {
  const library = photos(4);
  await withRoute(library, async ({ repo, send, immich }) => {
    await send();
    const stored = () => Object.fromEntries(repo.db.prepare('SELECT asset_id, file_created_at, missing_since FROM assets').all()
      .map((row) => [row.asset_id, { takenAt: row.file_created_at.slice(11, 16), missing: row.missing_since !== null }]));
    repo.markAssetsMissing(['photo-1']);
    for (const photo of library.slice(0, 3)) photo.takenAt = '2026-06-15T12:10:00.000Z';
    // The send has read photos 0 to 2 when newer answers about two of them arrive.
    const { searchMetadata } = immich;
    immich.searchMetadata = async (query) => {
      if (query.page === 4) {
        const newer = [{ id: 'photo-0', originalPath: '/photos/photo-0.jpg', fileCreatedAt: '2026-06-15T12:20:00.000Z' }];
        repo.refreshAssets(repo.changedAssets(newer));
        repo.markAssetsMissing(['photo-2']);
      }
      return searchMetadata(query);
    };
    assert.deepEqual((await send()).body, { total: 4, added: 0, alreadyListed: 4, truncated: false, incomplete: false });
    assert.deepEqual(stored(), {
      'photo-0': { takenAt: '12:20', missing: false },
      'photo-1': { takenAt: '12:10', missing: false }, // nothing newer: taken over
      'photo-2': { takenAt: '12:00', missing: true },
      'photo-3': { takenAt: '12:00', missing: false },
    });
  }, { pageLimit: 1 });
});

const readLimit = {
  status: 502,
  body: { error: {
    code: 'slice_read_limit',
    message: 'No photos added to Curate. This slice is too large to read in one go. Choose a smaller slice and try again.',
  } },
};

test('the page limit still adds new photos found so far and explains a repeat send with none', async () => {
  // One photo per page, so the 1,000-page limit ends the read before the slice does.
  const library = photos(1002);
  await withRoute(library, async ({ repo, send }) => {
    const list = (from) => {
      for (const { id } of library.slice(from)) repo.upsertAsset({ id });
      repo.reviewListAdd(library.slice(from).map((photo) => photo.id), 'send');
    };
    list(2);
    assert.deepEqual((await send()).body, { total: 1000, added: 2, alreadyListed: 998, truncated: false, incomplete: true });
    assert.equal(listed(repo, library), 1002);
    assert.deepEqual(await send(), readLimit);
  }, { pageLimit: 1 });
});

test('the item limit explains why no photos were added', async () => {
  await withRoute([], async ({ send, immich }) => {
    // Videos count toward the scan budget but cannot be added to Curate.
    let calls = 0;
    immich.searchMetadata = async ({ page, size }) => {
      calls++;
      const items = Array.from({ length: size }, (_, i) => ({ id: `${page}-${i}`, type: 'VIDEO' }));
      return { assets: { items, nextPage: page + 1 } };
    };
    assert.deepEqual(await send(), readLimit);
    assert.equal(calls, 251);
  });
});

test('the time limit explains why no photos were added', async (t) => {
  await withRoute(photos(1), async ({ send, immich }) => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const search = immich.searchMetadata;
    immich.searchMetadata = (query) => {
      now += 120_000;
      return search(query);
    };
    assert.deepEqual(await send(), readLimit);
  });
});

test('a broken search page is not a read limit', async () => {
  await withRoute([], async ({ send, immich }) => {
    immich.searchMetadata = async () => ({ assets: { items: [], nextPage: 1 } });
    await assert.rejects(send(), /non-progressing next page/);
  });
});

test('a slice that matches no photo is still refused', async () => {
  await withRoute([], async ({ send }) => {
    const { status, body } = await send();
    assert.equal(status, 400);
    assert.equal(body.error.code, 'empty_slice');
  });
});
