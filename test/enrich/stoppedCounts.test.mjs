import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { ImmichApiError, ImmichClient } from '../../src/immich.mjs';
import { createEnrichRoutes } from '../../src/routes/enrich.mjs';
import { photoIds, requestWorld, settle } from './requestWorld.mjs';

function check(world, status, succeeded, stopped, pending = 0) {
  const [run] = world.repo.listJobRuns();
  assert.equal(run.status, status);
  assert.deepEqual(run.counters, world.runner.status().counters);
  assert.equal(run.counters.succeeded, succeeded);
  assert.deepEqual(run.counters.stopped, stopped);
  const { failed, refused, interrupted } = run.counters.stopped;
  const recordedInterruptions = interrupted - pending;
  assert.equal(failed + refused + recordedInterruptions, run.counters.failed);
  const rows = world.results();
  assert.equal(run.counters.failed, (rows.failed ?? 0) + (rows.failed_infra ?? 0));
  return run;
}

function library(n, missing = 0) {
  const gone = new Set(photoIds(missing));
  const rows = photoIds(n).map(id => ({ id, type: 'IMAGE', visibility: 'timeline', isTrashed: false,
    updatedAt: '2026-01-01T00:00:00.000Z', originalFileName: `${id}.jpg` }));
  return new ImmichClient({ baseUrl: 'http://library.test/api', apiKey: 'made-up', fetchImpl: async (input, init) => {
    const path = new URL(input).pathname;
    if (path.endsWith('/search/metadata')) {
      const { visibility } = JSON.parse(init.body);
      return Response.json({ assets: { items: visibility === 'timeline' ? rows : [], nextPage: null } });
    }
    const id = path.split('/')[3];
    if (path.endsWith('/thumbnail')) return new Response(`image-of-${id}`, { headers: { 'content-type': 'image/jpeg' } });
    if (gone.has(id)) return new Response('missing', { status: 404 });
    return Response.json(rows.find(row => row.id === id));
  } });
}

test('a 429 keeps late successes and a retry during cooldown sends nothing', async () => {
  await requestWorld({ limit: 16, photos: 60, immich: library(60) }, async world => {
    let finished = false;
    await world.start({ assetIds: null, maxAnalyzed: 60, sendToCurate: true, onFinished: () => { finished = true; } });
    world.sent[0].ok(); await settle(100);
    const open = world.open();
    assert.equal(open.length, 16);
    open[0].fail(429); await settle();
    for (const request of open.slice(1, 7)) request.fail(429);
    for (const request of open.slice(7)) request.ok();
    await settle(60);
    const run = check(world, 'failed', 10, { failed: 0, refused: 7, interrupted: 0, notStarted: 43 });
    assert.equal(finished, false);
    assert.equal(world.repo.reviewListRows().length, 10);
    assert.ok(!world.log().some(line => line.startsWith('sent to Curate:')));
    assert.equal(run.retryableFailures, 7);
    assert.equal(run.retryIncludesInterruptedOrRefused, true);
    assert.equal(world.strikes(), 0);
    assert.equal(world.sent.length, 17);

    const handler = createEnrichRoutes({ enrichRunner: world.runner, repo: world.repo, config: world.config, requireImmich: () => true });
    const request = Object.assign(Readable.from([Buffer.from('{}')]), { method: 'POST', headers: { 'content-type': 'application/json' } });
    const response = { writeHead(code) { this.code = code; }, end(data) { this.body = JSON.parse(data); } };
    const connection = world.connection();
    await handler(request, response, new URL(`http://fixture.test/api/enrich/runs/${run.id}/retry`));
    await settle();
    assert.equal(response.code, 202);
    assert.equal(response.body.retryTargeted, 7);
    assert.match(world.runner.status().error, /cooling down/);
    assert.equal(world.runner.status().counters.analyzed, 0);
    assert.deepEqual(world.repo.listJobRuns().find(r => r.id === run.id).counters, run.counters);
    assert.equal(world.sent.length, 17);
    assert.deepEqual(world.connection(), connection);
  });
});

test('a sweep with 30 candidates and a budget of 60 never presents 48 unstarted photos after 12 starts', async () => {
  await requestWorld({ limit: 1, photos: 30, immich: library(30) }, async world => {
    await world.start({ assetIds: null, maxAnalyzed: 60 });
    for (let i = 0; i < 11; i++) { world.open()[0].ok(); await settle(); }
    world.open()[0].fail(429, 3600); await settle();
    assert.deepEqual(world.runner.status().progress, { position: 12, total: 60 });
    check(world, 'failed', 11, { failed: 0, refused: 1, interrupted: 0 });
  });
});

test('discovery drops the unstarted total when the remaining candidates are gone', async () => {
  await requestWorld({ limit: 4, photos: 10, immich: library(10, 3) }, async world => {
    await world.start({ assetIds: null, maxAnalyzed: 10 });
    for (let i = 0; i < 4; i++) { world.open()[0].ok(); await settle(); }
    assert.equal(world.sent.length, 7);
    assert.ok(world.log().some(line => line.includes('no more assets to scan')));
    const [refused, ...others] = world.open();
    refused.fail(429);
    for (const r of others) r.ok();
    await settle();
    check(world, 'failed', 6, { failed: 0, refused: 1, interrupted: 0 });
  });
});

test('a partially loaded selection cannot supply a total at Cancel or shutdown', async () => {
  for (const limit of [1, 4]) {
    const loading = Promise.withResolvers();
    const immich = { async getAsset(id) { await loading.promise; return { id }; } };
    await requestWorld({ limit, photos: 100, immich }, async world => {
      await world.start();
      const stopping = limit === 1 ? world.runner.stop() : world.runner.cancel();
      loading.resolve();
      await stopping;
      await settle();
      assert.equal(world.sent.length, 0);
      check(world, 'cancelled', 0, { failed: 0, refused: 0, interrupted: 0 });
    });
  }
});

test('a paged offset sweep cannot infer eligible photos from a full page', async () => {
  for (const more of [false, true]) {
    const ids = photoIds(more ? 20 : 10);
    const immich = { listImageAssets: async ({ offset }) => ids.slice(offset - 1, offset + 9).map(id => ({ id })) };
    await requestWorld({ limit: 1, immich }, async world => {
      await world.start({ assetIds: more ? ids.slice(0, 6) : ids.slice(2) });
      await world.finish();
      await world.start({ assetIds: null, offset: 1, limit: 10, maxAnalyzed: 6 });
      world.open()[0].ok(); await settle();
      world.open()[0].fail(429, 3600); await settle();
      assert.deepEqual(world.runner.status().counters.stopped, { failed: 0, refused: 1, interrupted: 0 });
    });
  }
});

test('only a stopped run checks the remaining fixed selection and a failed lookup loses no outcomes', async () => {
  await requestWorld({ limit: 1 }, async world => {
    let calls = 0;
    world.repo.assetIdsNeedingWork = () => { calls++; throw new Error('lookup unavailable'); };
    await world.start({ assetIds: world.ids.slice(0, 2) });
    await world.finish();
    assert.equal(calls, 0);
    await world.start({ assetIds: world.ids.slice(2) });
    world.open()[0].ok(); await settle();
    world.open()[0].fail(429, 3600); await settle();
    const [run] = world.repo.listJobRuns();
    assert.equal(calls, 1);
    assert.equal(run.counters.succeeded, 1);
    assert.deepEqual(run.counters.stopped, { failed: 0, refused: 1, interrupted: 0 });
  });
});

test('reopening a selection excludes already enriched photos beyond the stop', async () => {
  await requestWorld({ limit: 4 }, async world => {
    await world.start({ assetIds: world.ids.slice(2) });
    await world.finish();
    await world.start({ reopenDecided: true, skipAnySuccessful: false });
    world.open()[0].fail(401); await settle();
    assert.deepEqual(world.runner.status().counters.stopped, { failed: 0, refused: 1, interrupted: 0, notStarted: 1 });
  });
});

test('Cancel and both shutdown paths count each open request once, even after late answers', async () => {
  for (const end of ['cancel', 'drain', 'timeout']) {
    const limit = end === 'cancel' ? 6 : 8;
    await requestWorld({ limit, photos: limit + 1 }, async world => {
      await world.start({ sendToCurate: true });
      world.sent[0].ok(); await settle();
      const open = world.open();
      assert.equal(open.length, limit);
      const hangs = end === 'timeout';
      world.ignoreAbort = hangs;
      if (end === 'cancel') world.runner.cancel();
      else {
        const stopping = world.runner.stop(3000);
        await settle();
        if (hangs) await world.advance(3000);
        assert.equal(await stopping, !hangs);
      }
      await settle();
      const run = check(world, hangs ? 'interrupted' : 'cancelled', 1,
        { failed: 0, refused: 0, interrupted: limit }, hangs ? limit : 0);
      assert.equal(run.retryableFailures, hangs ? 0 : limit);
      assert.equal(world.strikes(), 0);
      if (!hangs) assert.deepEqual(world.log().filter(line => line.startsWith('sent to Curate:')),
        ['sent to Curate: 1 photo(s) newly listed for review']);
      const saved = world.history();
      for (const r of open) r.ok();
      await settle(60);
      assert.deepEqual(world.history(), saved);
      assert.deepEqual(world.runner.status().counters, run.counters);
    });
  }
});

test('Cancel during the wait after a 429 counts the photo without inventing a failure row', async () => {
  await requestWorld({ limit: 1, photos: 3 }, async world => {
    (await world.ramp())[0].fail(429); await settle();
    world.runner.cancel(); await world.advance(500);
    check(world, 'cancelled', 1, { failed: 0, refused: 0, interrupted: 1, notStarted: 1 }, 1);
  });
});

test('unusable answers, failed downloads, provider refusals and lost connections stay distinct in one run', async () => {
  await requestWorld({ limit: 4, photos: 6 }, async world => {
    world.download = id => { if (id === world.ids[0]) throw new ImmichApiError('download unavailable', 503); };
    const [bad, refused, lost, late] = await world.ramp();
    bad.ok({ invalid: true }); await settle();
    world.open().find(r => r.photo === bad.photo).ok({ invalid: true }); await settle();
    refused.fail(503); await settle();
    lost.lose(); late.ok(); await settle();
    const run = check(world, 'failed', 2, { failed: 2, refused: 1, interrupted: 1 });
    assert.equal(world.strikes(), 1, 'only the unusable answer earns a strike');
    assert.equal(run.retryableFailures, 4);
    assert.equal(run.retryIncludesInterruptedOrRefused, true);
    world.repo.markAssetsMissing([lost.photo, refused.photo]);
    const [updated] = world.repo.listJobRuns();
    assert.equal(updated.retryableFailures, 2);
    assert.ok(!updated.retryIncludesInterruptedOrRefused);
    assert.deepEqual(updated.counters, run.counters);
  });
});

test('a download cancelled before submission is unsent, including alongside open requests', async () => {
  await requestWorld({ limit: 3, photos: 5 }, async world => {
    world.download = (id, { signal }) => id !== world.ids[2] ? undefined
      : new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled'))));
    await world.ramp();
    assert.equal(world.sent.length, 2);
    world.runner.cancel(); await settle();
    check(world, 'cancelled', 1, { failed: 0, refused: 0, interrupted: 1, notStarted: 3 });
  });
});
