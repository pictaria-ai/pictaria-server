import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from '../../src/enrich/repository.mjs';
import { ReviewService } from '../../src/enrich/reviewService.mjs';
import { AiTagSyncService } from '../../src/enrich/aiTagSync.mjs';
import { TagWriteCoordinator } from '../../src/enrich/tagWriteCoordinator.mjs';
import { ImmichApiError } from '../../src/immich.mjs';
import { runBatch } from '../../src/enrich/runner.mjs';
import { loadV1Taxonomy, sampleOutput } from './helpers.mjs';

const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
const taxonomy = loadV1Taxonomy();
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

class Immich {
  tags = new Map();
  photos = new Map();
  calls = [];
  error = null;
  onWrite = null;
  dropRemoval = false;
  restarting = false;
  searchDown = false;
  async searchMetadata() {
    if (this.searchDown) throw new ImmichApiError('Immich request failed with status 503', 503);
    if (this.restarting) throw new ImmichApiError('Cannot POST /api/search/metadata', 404);
    return { assets: { items: [{ id: 'another-photo' }] } };
  }
  async getAsset(assetId) {
    this.calls.push(['get', assetId]);
    if (this.error) throw this.error;
    if (this.restarting) throw new ImmichApiError(`Cannot GET /api/assets/${assetId}`, 404);
    if (!this.photos.has(assetId)) throw new ImmichApiError('Not found or no asset.read access', 400);
    return { id: assetId, type: 'IMAGE', tags: [...this.photos.get(assetId)].map(value => ({ id: value, value })) };
  }
  async getAssetThumbnail() { return { data: Buffer.from('photo'), contentType: 'image/jpeg' }; }
  async listTags() { this.calls.push(['list']); return [...this.tags].map(([value]) => ({ id: value, value })); }
  async upsertTags(tags) { for (const tag of tags) this.tags.set(tag, tag); return tags.map(value => ({ id: value, value })); }
  async tagAssetsBulk({ assetIds, tagIds }) {
    this.calls.push(['add', assetIds, tagIds]);
    await this.onWrite?.();
    for (const assetId of assetIds) for (const tag of tagIds) this.photos.get(assetId).add(tag);
  }
  async untagAssets({ assetIds, tagId }) {
    this.calls.push(['remove', assetIds, tagId]);
    if (!this.dropRemoval) for (const assetId of assetIds) this.photos.get(assetId).delete(tagId);
  }
}

async function fixture(work) {
  const dir = mkdtempSync(join(tmpdir(), 'pic347-'));
  const repo = new Repository(join(dir, 'enrichment.sqlite')); repo.initSchema();
  const immich = new Immich(); const config = { enrichEnabled: true };
  const tagWrites = new TagWriteCoordinator();
  const review = new ReviewService({ repo, immich, taxonomy, config, tagWrites, verifyDelayMs: 0 });
  const sync = new AiTagSyncService({ repo, immich, review, config, tagWrites }); sync.stopped = false;
  function seed(n, tags = ['ai/scene/mountains']) {
    const assetId = id(n); repo.upsertAsset({ id: assetId });
    if (!immich.photos.has(assetId)) immich.photos.set(assetId, new Set());
    const runId = repo.recordProcessingRun({ assetId, provider: 'test', model: 'test', promptVersion: 'v1', taxonomyVersion: 'v1', status: 'succeeded', normalizedOutput: sampleOutput() });
    repo.replaceAssetTags({ assetId, decisions: tags.map(tag => ({ tag, source: 'ai', confidence: 1, reason: 'test' })), model: 'test', taxonomyVersion: 'v1' });
    repo.aiTagSync.enqueue(assetId, runId); return assetId;
  }
  try { await work({ repo, immich, sync, review, config, tagWrites, seed, dir }); }
  finally { await sync.stop(); repo.close(); rmSync(dir, { recursive: true, force: true }); }
}

test('AI sync reconciles stale tags, preserves frame and user tags, and makes no Curate decision', async () => {
  await fixture(async ({ repo, immich, sync, seed }) => {
    const assetId = seed(1); immich.photos.get(assetId).add('ai/scene/old'); immich.photos.get(assetId).add('frame/never-show'); immich.photos.get(assetId).add('holiday');
    await sync.tick();
    assert.deepEqual([...immich.photos.get(assetId)].sort(), ['ai/scene/mountains', 'frame/never-show', 'holiday']);
    assert.equal(repo.aiTagSync.status().written, 1);
    assert.equal(repo.pendingSyncJobCount(), 0);
    assert.equal(repo.db.prepare('SELECT COUNT(*) n FROM manual_overrides').get().n, 0);
    assert.equal(repo.db.prepare('SELECT COUNT(*) n FROM review_list').get().n, 0);
  });
});

test('unresolved tag IDs defer AI sync without removing tags and recover on retry', async () => {
  await fixture(async ({ repo, immich, sync, seed }) => {
    const assetId = seed(1);
    const originalTags = ['ai/scene/old', 'frame/favorite', 'holiday'];
    for (const tag of originalTags) immich.photos.get(assetId).add(tag);
    const upsert = immich.upsertTags.bind(immich);
    immich.upsertTags = async () => []; // Successful response, no IDs in the refresh either.
    await sync.tick();
    assert.deepEqual([...immich.photos.get(assetId)], originalTags);
    assert.equal(immich.calls.filter(([kind]) => kind === 'list').length, 2);
    assert.equal(repo.aiTagSync.status().pending, 1);
    assert.equal(repo.aiTagSync.status().written, 0);
    assert.match(repo.aiTagSync.status().lastError, /Unable to resolve Immich tag IDs/);
    assert.ok(repo.aiTagSync.status().retryAfter > Date.now());
    assert.equal(await sync.tick(), false);

    // Immich creates the tags but omits them from its successful upsert response.
    immich.upsertTags = async tags => { await upsert(tags); return []; };
    sync.retry();
    await sync.tick();
    assert.equal(repo.aiTagSync.status().written, 1);
    assert.equal(repo.aiTagSync.status().pending, 0);
    assert.deepEqual([...immich.photos.get(assetId)].sort(), ['ai/scene/mountains', 'frame/favorite', 'holiday']);
    assert.equal(repo.pendingSyncJobCount(), 0);
  });
});

test('new enrichment during an HTTP write survives stale completion and converges to latest tags', async () => {
  await fixture(async ({ immich, sync, seed, repo }) => {
    const assetId = seed(1); const entered = deferred(); const release = deferred();
    immich.onWrite = async () => { entered.resolve(); await release.promise; };
    const first = sync.tick(); await entered.promise;
    seed(1, ['ai/scene/water']); release.resolve(); await first;
    assert.equal(repo.aiTagSync.status().pending, 1);
    immich.onWrite = null; await sync.tick();
    assert.deepEqual([...immich.photos.get(assetId)], ['ai/scene/water']);
    assert.equal(repo.aiTagSync.status().written, 1);
  });
});

test('outage pauses only AI sync; Curate decisions can still be recorded and sent during backoff', async () => {
  await fixture(async ({ seed, immich, repo, sync, review }) => {
    for (let n = 1; n <= 30; n++) seed(n);
    immich.error = new ImmichApiError('permission unavailable', 403);
    await sync.tick();
    assert.equal(repo.aiTagSync.status().pending, 30); assert.equal(repo.aiTagSync.status().failed, 0);
    assert.equal(repo.pendingSyncJobCount(), 0);
    assert.equal(repo.db.prepare('SELECT SUM(attempts) n FROM ai_tag_sync').get().n, 0);
    repo.reviewListAdd([id(1)], 'test'); review.applyDecision({ action: 'favorite', assetIds: [id(1)] });
    immich.error = null; await review.pushDecisionToImmich(repo.nextSyncJob());
    assert.ok(immich.photos.get(id(1)).has('frame/favorite'));
    assert.equal(await sync.tick(), false); // still in AI backoff
    sync.retry(); await sync.tick(); assert.equal(repo.aiTagSync.status().written, 10);
  });
});

test('human work has priority between AI slices and never overlaps tag writes', async () => {
  const lock = new TagWriteCoordinator(); const entered = deferred(); const release = deferred(); const order = [];
  const first = lock.run(async () => { order.push('ai1'); entered.resolve(); await release.promise; order.push('ai1 done'); }, { priority: 0 });
  await entered.promise;
  const second = lock.run(() => { order.push('ai2'); }, { priority: 0 });
  const human = lock.run(() => { order.push('decision'); }, { priority: 2 });
  release.resolve(); await Promise.all([first, second, human]);
  assert.deepEqual(order, ['ai1', 'ai1 done', 'decision', 'ai2']);
});

test('deleted photo is skipped; disabled Enrich pauses and a slice is bounded', async () => {
  await fixture(async ({ seed, immich, sync, repo, config }) => {
    for (let n = 1; n <= 25; n++) seed(n);
    immich.photos.delete(id(1)); config.enrichEnabled = false;
    assert.equal(await sync.tick(), false); assert.equal(immich.calls.length, 0);
    config.enrichEnabled = true; await sync.tick();
    assert.equal(repo.aiTagSync.status().skipped, 1); assert.equal(repo.aiTagSync.status().written, 9); assert.equal(repo.aiTagSync.status().pending, 15);
    assert.equal(immich.calls.filter(c => c[0] === 'list').length, 1);
  });
});

test('while Immich restarts, tags wait without losing an attempt and are synced afterwards', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const nextMs = () => new Promise(resolve => setTimeout(resolve, 5));
    seed(1); await nextMs(); seed(2); await nextMs();
    immich.restarting = true;
    // More rounds than the five attempts of a photo-specific failure.
    for (let round = 1; round <= 7; round++) {
      assert.equal(await sync.tick(), true);
      const { pending, skipped, failed, retryAfter, lastError } = repo.aiTagSync.status();
      assert.deepEqual({ pending, skipped, failed }, { pending: 2, skipped: 0, failed: 0 });
      assert.ok(retryAfter > Date.now(), 'the lane pauses');
      assert.match(lastError, /not answering normally right now.*stays queued/);
      assert.deepEqual(repo.aiTagSync.next().map(item => item.attempts), [0, 0]);
      repo.aiTagSync.defer(null, 0); await nextMs();
    }
    // The waiting photo goes behind the other one.
    assert.deepEqual(immich.calls.filter(c => c[0] === 'get').slice(0, 3).map(c => c[1]), [id(1), id(2), id(1)]);
    immich.restarting = false; await sync.tick();
    assert.equal(repo.aiTagSync.status().written, 2); assert.equal(repo.aiTagSync.status().lastError, null);
  });
});

test('a waiting photo does not hold up the photos read before it', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const nextMs = () => new Promise(resolve => setTimeout(resolve, 5));
    const readable = seed(1); await nextMs(); const waiting = seed(2); await nextMs(); const last = seed(3); await nextMs();
    // Immich does not show one photo, and its search is out of order for good.
    immich.photos.delete(waiting); immich.searchDown = true;
    await sync.tick();
    assert.ok(immich.photos.get(readable).has('ai/scene/mountains'));
    let status = repo.aiTagSync.status();
    assert.equal(status.written, 1); assert.ok(status.retryAfter > Date.now(), 'the lane still pauses');
    assert.match(status.lastError, /not answering normally right now/);
    repo.aiTagSync.defer(null, 0); await sync.tick();
    assert.ok(immich.photos.get(last).has('ai/scene/mountains'));
    status = repo.aiTagSync.status();
    assert.deepEqual([status.written, status.pending, status.failed], [2, 1, 0]);
    assert.deepEqual(repo.aiTagSync.next().map(item => [item.assetId, item.attempts]), [[waiting, 0]]);
  });
});

test('a photo whose tags Immich refuses gives up while another one waits, so it cannot hold up a third', async () => {
  for (const [message, status] of [['Not found or no asset.update access', 400], ['Not Found', 404]]) {
    await fixture(async ({ seed, immich, sync, repo }) => {
      const nextMs = () => new Promise(resolve => setTimeout(resolve, 5));
      const round = async () => { await nextMs(); await sync.tick(); repo.aiTagSync.defer(null, 0); };
      const refused = seed(1); await nextMs(); const waiting = seed(2);
      immich.photos.delete(waiting); immich.searchDown = true;
      const write = immich.tagAssetsBulk;
      immich.tagAssetsBulk = async function (body) {
        if (body.assetIds.includes(refused)) throw new ImmichApiError(message, status);
        return write.call(this, body);
      };
      for (let i = 0; i < 5; i += 1) await round();
      const third = seed(3);
      for (let i = 0; i < 12; i += 1) await round();
      assert.ok(immich.photos.get(third).has('ai/scene/mountains'), String(status));
      const { written, failed, pending } = repo.aiTagSync.status();
      assert.deepEqual({ written, failed, pending }, { written: 1, failed: 1, pending: 1 });
      assert.deepEqual(repo.aiTagSync.next().map(item => [item.assetId, item.attempts]), [[waiting, 0]]);
    });
  }
});

test('a photo that disappears during the check after a write costs no attempt, and the next round decides', async () => {
  for (const [message, status] of [['Not found or no asset.read access', 400], ['Cannot GET /api/assets/x', 404], ['Immich request failed with status 404', 404]]) {
    for (const [searchDown, comesBack] of [[true, true], [false, true], [false, false]]) {
      const label = JSON.stringify({ message, searchDown, comesBack });
      await fixture(async ({ seed, immich, sync, repo }) => {
        const nextMs = () => new Promise(resolve => setTimeout(resolve, 5));
        const photo = seed(1); await nextMs(); seed(2);
        repo.db.prepare('UPDATE ai_tag_sync SET attempts=4').run(); // one more failure would give up
        const { getAsset } = immich;
        let away = false;
        immich.onWrite = () => { away = true; immich.searchDown = searchDown; };
        immich.getAsset = async function (assetId) {
          if (away && assetId === photo) throw new ImmichApiError(message, status, `GET /assets/${assetId}`);
          return getAsset.call(this, assetId);
        };
        await sync.tick();
        assert.deepEqual(repo.aiTagSync.next().map(item => [item.assetId, item.attempts]), [[photo, 4]], label);
        assert.equal(repo.aiTagSync.status().written, 1, label);
        assert.ok(repo.aiTagSync.status().retryAfter > Date.now(), label);
        immich.searchDown = false;
        immich.getAsset = getAsset;
        if (!comesBack) immich.photos.delete(photo);
        repo.aiTagSync.defer(null, 0); await sync.tick();
        const { written, skipped, failed, pending } = repo.aiTagSync.status();
        assert.deepEqual({ written, skipped, failed, pending }, { written: comesBack ? 2 : 1, skipped: comesBack ? 0 : 1, failed: 0, pending: 0 }, label);
      });
    }
  }
});

test('photos that Immich keeps losing after the write do not hold up the others', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const nextMs = () => new Promise(resolve => setTimeout(resolve, 5));
    const lost = [seed(1), seed(2)]; await nextMs();
    const others = []; for (let n = 3; n <= 12; n += 1) others.push(seed(n));
    // Two servers behind one address disagree: every second read is refused.
    const { getAsset } = immich; const reads = new Map();
    immich.getAsset = async function (assetId) {
      reads.set(assetId, (reads.get(assetId) ?? 0) + 1);
      if (lost.includes(assetId) && reads.get(assetId) % 2 === 0) throw new ImmichApiError('Not found or no asset.read access', 400, `GET /assets/${assetId}`);
      return getAsset.call(this, assetId);
    };
    for (let i = 0; i < 2; i += 1) { await sync.tick(); repo.aiTagSync.defer(null, 0); }
    for (const assetId of others) assert.ok(immich.photos.get(assetId).has('ai/scene/mountains'));
    const { written, failed, pending } = repo.aiTagSync.status();
    assert.deepEqual({ written, failed, pending }, { written: 10, failed: 0, pending: 2 });
    assert.deepEqual(repo.aiTagSync.next().map(item => [item.assetId, item.attempts]), lost.map(assetId => [assetId, 0]));
  });
});

test('a refused write counts as an attempt even when a proxy answers it like a missing photo route', async () => {
  for (const request of ['DELETE /tags/old/assets', 'GET /tags']) {
    await fixture(async ({ seed, immich, sync, repo }) => {
      const refused = seed(1); immich.photos.get(refused).add('ai/scene/old');
      const refuse = async () => { throw new ImmichApiError('Cannot GET /api/404', 404, request); };
      if (request === 'GET /tags') immich.listTags = refuse; else immich.untagAssets = refuse;
      for (let i = 0; i < 5; i += 1) { await sync.tick(); repo.aiTagSync.defer(null, 0); }
      const { failed, pending } = repo.aiTagSync.status();
      assert.deepEqual({ failed, pending }, { failed: 1, pending: 0 }, request);
    });
  }
});

test('retry checks photos again that Immich did not show, and only those', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const back = seed(1); seed(2); immich.photos.delete(back);
    await sync.tick();
    assert.deepEqual({ ...repo.db.prepare('SELECT status, last_error FROM ai_tag_sync WHERE asset_id=?').get(back) },
      { status: 'skipped', last_error: 'Immich no longer shows this photo to Pictaria.' });
    immich.photos.set(back, new Set());
    assert.equal(sync.retry(), 1); await sync.tick();
    const { written, skipped, pending } = repo.aiTagSync.status();
    assert.deepEqual({ written, skipped, pending }, { written: 2, skipped: 0, pending: 0 });
    assert.ok(immich.photos.get(back).has('ai/scene/mountains'));
  });
});

test('a silently dropped removal is verified and never acknowledged as synced', async () => {
  await fixture(async ({ seed, immich, repo, sync }) => {
    const assetId = seed(1, []); immich.photos.get(assetId).add('ai/scene/old'); immich.dropRemoval = true;
    await sync.tick(); assert.equal(repo.aiTagSync.status().written, 0); assert.equal(repo.aiTagSync.status().pending, 1);
    assert.match(repo.aiTagSync.status().lastError, /Still present/);
    immich.dropRemoval = false; sync.retry(); await sync.tick();
    assert.equal(repo.aiTagSync.status().written, 1);
    assert.deepEqual([...immich.photos.get(assetId)], []);
  });
});

test('pending work and backoff survive database reopen; stale failure cannot fail a newer generation', async () => {
  await fixture(async ({ seed, repo, dir }) => {
    seed(1); const old = repo.aiTagSync.next()[0]; seed(1, ['ai/scene/water']);
    repo.aiTagSync.failure(old, 'old failure'); repo.aiTagSync.mark(old, 'written');
    repo.aiTagSync.defer('temporary outage', Date.now() + 30000);
    const reopened = new Repository(join(dir, 'enrichment.sqlite')); reopened.initSchema();
    try {
      assert.equal(reopened.aiTagSync.status().pending, 1); assert.equal(reopened.aiTagSync.next()[0].attempts, 0);
      assert.match(reopened.aiTagSync.status().lastError, /temporary outage/);
    } finally { reopened.close(); }
  });
});

for (const listForReview of [false, true]) test(`each successful photo queues tags before the batch ends (Send to Curate ${listForReview})`, async () => {
  await fixture(async ({ repo, immich, sync }) => {
    for (const n of [1, 2]) immich.photos.set(id(n), new Set());
    const entered = deferred(); const release = deferred(); let calls = 0;
    const provider = { providerName: 'local_lmstudio', modelName: 'test', async analyzeImage() {
      if (++calls === 2) { entered.resolve(); await release.promise; }
      return { normalizedOutput: sampleOutput() };
    } };
    const running = runBatch({ immich, repo, provider, taxonomy, systemPrompt: 'test', userTemplate: '{approved_tags}',
      assetIds: [id(1), id(2)], limit: 2, syncAiTags: true, listForReview });
    await entered.promise;
    try {
      assert.equal(repo.aiTagSync.status().pending, 1);
      await sync.tick(); assert.ok(immich.photos.get(id(1)).has('ai/scene/mountains'));
      assert.equal(repo.db.prepare('SELECT COUNT(*) n FROM review_list').get().n, listForReview ? 1 : 0);
    } finally { release.resolve(); }
    const result = await running; assert.equal(result.counters.succeeded, 2); assert.equal(repo.aiTagSync.status().pending, 1);
  });
});

test('curating the same photo during AI write preserves the decision and completes both operations', async () => {
  await fixture(async ({ seed, repo, immich, sync, review }) => {
    const assetId = seed(1); repo.reviewListAdd([assetId], 'test');
    const entered = deferred(); const release = deferred();
    immich.onWrite = async () => { entered.resolve(); await release.promise; };
    const ai = sync.tick(); await entered.promise;
    review.applyDecision({ action: 'reject', assetIds: [assetId] });
    const decision = review.pushDecisionToImmich(repo.nextSyncJob());
    release.resolve(); await Promise.all([ai, decision]);
    assert.ok(immich.photos.get(assetId).has('frame/never-show'));
    assert.ok(!immich.photos.get(assetId).has('frame/eligible'));
    assert.ok(immich.photos.get(assetId).has('ai/scene/mountains'));
    assert.equal(repo.aiTagSync.status().written, 1);
  });
});

test('Curate releases the lane while settling and cannot repair obsolete AI tags after a newer enrichment sync', async () => {
  await fixture(async ({ seed, repo, immich, sync, review }) => {
    const assetId = seed(1); repo.reviewListAdd([assetId], 'test');
    const receipt = review.applyDecision({ action:'approve', assetIds:[assetId] }).receipt;
    const entered = deferred(), release = deferred();
    const verify = review.verifyAndRepairTags.bind(review); let held = false;
    review.verifyAndRepairTags = async (job, options) => {
      if (!held && job.add.includes('frame/eligible')) { held = true; entered.resolve(); await release.promise; }
      return verify(job, options);
    };
    const waitFor = async condition => {
      const deadline = Date.now() + 5000;
      while (!condition()) { assert.ok(Date.now() < deadline, 'sync did not finish'); await new Promise(r => setTimeout(r, 5)); }
    };
    review.startSyncWorker();
    try {
      await entered.promise;
      seed(1, ['ai/scene/water']);
      let aiDone = false;
      const ai = sync.tick().then(() => { aiDone = true; });
      await waitFor(() => aiDone); await ai;
      assert.ok(!immich.photos.get(assetId).has('ai/scene/mountains'));
      const afterNewTags = immich.calls.length;
      release.resolve(); await waitFor(() => repo.pendingSyncJobCount() === 0);
      assert.ok(immich.calls.slice(afterNewTags).every(([kind,,tags]) => kind !== 'add' || !tags.includes('ai/scene/mountains')));
      assert.deepEqual([...immich.photos.get(assetId)].sort(), ['ai/scene/water','frame/eligible']);
      assert.equal(repo.decisions.status(receipt.operationId).sync, 'synced');
      assert.equal(repo.aiTagSync.status().written, 1);
    } finally { release.resolve(); await review.stopSyncWorker(); }
  });
});

test('a persistently inconsistent photo is parked without failing successfully verified neighbors', async () => {
  await fixture(async ({ seed, repo, immich, sync }) => {
    const bad = seed(1); seed(2); immich.photos.get(bad).add('ai/scene/old'); immich.dropRemoval = true;
    for (let n = 0; n < 5; n++) { repo.aiTagSync.defer(null, 0); await sync.tick(); }
    assert.equal(repo.aiTagSync.status().failed, 1); assert.equal(repo.aiTagSync.status().written, 1);
    immich.dropRemoval = false; assert.equal(sync.retry(), 1); await sync.tick();
    assert.equal(repo.aiTagSync.status().written, 2);
  });
});

// Immich refuses every tag write that names one of these photos.
function refuseWrites(immich, photos, { message = 'Not found or no tag.asset access', status = 400 } = {}) {
  for (const method of ['tagAssetsBulk', 'untagAssets']) {
    const send = immich[method];
    immich[method] = async function (body) {
      if (!body.assetIds.some(assetId => photos.includes(assetId))) return send.call(this, body);
      this.calls.push([method === 'untagAssets' ? 'remove' : 'add', body.assetIds, body.tagId ?? body.tagIds]);
      throw new ImmichApiError(message, status);
    };
  }
}
const writesOf = immich => immich.calls.filter(([kind]) => ['add', 'remove'].includes(kind));
const rowsOf = repo => Object.fromEntries(repo.db.prepare('SELECT asset_id, status, attempts FROM ai_tag_sync').all()
  .map(row => [row.asset_id, [row.status, row.attempts]]));
const SCENE = 'ai/scene/mountains';
const OLD = 'ai/scene/old';

test('a refused removal costs only its own photo an attempt; the rest of the batch is written', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const photos = []; for (let n = 1; n <= 10; n += 1) photos.push(seed(n));
    const [refused, ...others] = photos;
    immich.photos.get(refused).add(OLD);
    refuseWrites(immich, [refused]);
    await sync.tick();
    // The write named one photo, so there is nothing to split.
    assert.deepEqual(writesOf(immich), [['remove', [refused], OLD], ['add', others, [SCENE]]]);
    assert.deepEqual(rowsOf(repo), Object.fromEntries(photos.map(photo => [photo, photo === refused ? ['pending', 1] : ['written', 0]])));
    for (const photo of others) assert.deepEqual([...immich.photos.get(photo)], [SCENE]);
    const { lastError, retryAfter } = repo.aiTagSync.status();
    assert.equal(lastError, 'Not found or no tag.asset access');
    assert.ok(retryAfter > Date.now(), 'the lane pauses after a refusal, as before');
    for (let round = 2; round <= 5; round += 1) {
      assert.equal(repo.aiTagSync.status().failed, 0);
      repo.aiTagSync.defer(null, 0); await sync.tick();
    }
    assert.deepEqual(rowsOf(repo)[refused], ['failed', 5]);
    assert.equal(repo.aiTagSync.status().written, 9);
  });
});

test('a photo on its last attempt is written although a neighbor is refused', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const refused = seed(1, []); const last = seed(2);
    immich.photos.get(refused).add(OLD);
    repo.db.prepare('UPDATE ai_tag_sync SET attempts=4 WHERE asset_id=?').run(last);
    refuseWrites(immich, [refused]);
    await sync.tick();
    assert.deepEqual(rowsOf(repo), { [refused]: ['pending', 1], [last]: ['written', 4] });
    assert.deepEqual([...immich.photos.get(last)], [SCENE]);
  });
});

test('a refused write for several photos is sent again photo by photo', async () => {
  for (const kind of ['remove', 'add']) {
    await fixture(async ({ seed, immich, sync, repo }) => {
      const photos = [1, 2, 3].map(n => seed(n, kind === 'add' ? [SCENE] : []));
      if (kind === 'remove') for (const photo of photos) immich.photos.get(photo).add(OLD);
      const [refused, second, third] = photos; const tag = kind === 'add' ? [SCENE] : OLD;
      refuseWrites(immich, [refused]);
      await sync.tick();
      assert.deepEqual(writesOf(immich), [photos, [refused], [second], [third]].map(ids => [kind, ids, tag]), kind);
      assert.deepEqual(rowsOf(repo), { [refused]: ['pending', 1], [second]: ['written', 0], [third]: ['written', 0] }, kind);
      for (const photo of [second, third]) assert.deepEqual([...immich.photos.get(photo)], kind === 'add' ? [SCENE] : [], kind);
    });
  }
});

test('photos that Immich accepts one at a time are written without losing an attempt', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const photos = [seed(1), seed(2), seed(3)];
    const write = immich.tagAssetsBulk;
    immich.tagAssetsBulk = async function (body) {
      if (body.assetIds.length > 1) throw new ImmichApiError('Bad request', 400);
      return write.call(this, body);
    };
    await sync.tick();
    assert.deepEqual(rowsOf(repo), Object.fromEntries(photos.map(photo => [photo, ['written', 0]])));
    assert.deepEqual([repo.aiTagSync.status().lastError, repo.aiTagSync.status().retryAfter], [null, 0]);
  });
});

test('a tag Immich will not create costs only the photos that need it an attempt', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const bad = 'ai/scene/bad';
    const needsBad = [seed(1, [bad, SCENE]), seed(2, [bad])]; const fine = seed(3); const onlyRemoval = seed(4, []);
    immich.photos.get(onlyRemoval).add(OLD);
    const upsert = immich.upsertTags;
    immich.upsertTags = async function (tags) {
      if (tags.includes(bad)) throw new ImmichApiError('Bad request', 400, 'PUT /tags');
      return upsert.call(this, tags);
    };
    await sync.tick();
    assert.deepEqual(rowsOf(repo), { [needsBad[0]]: ['pending', 1], [needsBad[1]]: ['pending', 1], [fine]: ['written', 0], [onlyRemoval]: ['written', 0] });
    assert.deepEqual(writesOf(immich), [['remove', [onlyRemoval], OLD], ['add', [fine], [SCENE]]]);
  });
});

test('a refused tag lookup is not repeated for each photo, and photos that only lose tags do not need it', async () => {
  for (const during of ['write', 'repair']) {
    await fixture(async ({ seed, immich, sync, repo }) => {
      const needTags = [seed(1), seed(2), seed(3)]; const onlyRemoval = seed(4, []);
      immich.photos.get(onlyRemoval).add(OLD);
      const { listTags, tagAssetsBulk } = immich; let lookups = 0;
      const refuse = async () => { lookups += 1; throw new ImmichApiError('Cannot GET /api/tags', 404, 'GET /tags'); };
      if (during === 'write') immich.listTags = refuse;
      // Immich acknowledges the additions without applying them.
      else immich.tagAssetsBulk = async () => { immich.listTags = refuse; };
      await sync.tick();
      assert.equal(lookups, 1, during);
      assert.deepEqual(rowsOf(repo), { ...Object.fromEntries(needTags.map(photo => [photo, ['pending', 1]])), [onlyRemoval]: ['written', 0] }, during);
      Object.assign(immich, { listTags, tagAssetsBulk });
      repo.aiTagSync.defer(null, 0); await sync.tick();
      assert.equal(repo.aiTagSync.status().written, 4, during);
    });
  }
});

test('when Immich refuses the repair of every photo, the round ends without another wait', async () => {
  await fixture(async ({ seed, immich, sync, review, repo }) => {
    const photos = [seed(1), seed(2)]; let waits = 0;
    Object.defineProperty(review, 'verifyDelayMs', { get() { waits += 1; return 0; } });
    immich.tagAssetsBulk = async () => { refuseWrites(immich, photos); };
    await sync.tick();
    assert.equal(waits, 1);
    assert.deepEqual(rowsOf(repo), Object.fromEntries(photos.map(photo => [photo, ['pending', 1]])));
  });
});

test('when Immich refuses every photo, each loses one attempt a round and the round ends', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    // Two writes each: a photo refused once is not asked about again.
    const photos = [1, 2, 3].map(n => seed(n)); for (const photo of photos) immich.photos.get(photo).add(OLD);
    refuseWrites(immich, photos);
    for (let round = 1; round <= 5; round += 1) {
      immich.calls = []; await sync.tick();
      assert.deepEqual(writesOf(immich), [photos, ...photos.map(photo => [photo])].map(ids => ['remove', ids, OLD]));
      const expected = [round === 5 ? 'failed' : 'pending', round];
      assert.deepEqual(rowsOf(repo), Object.fromEntries(photos.map(photo => [photo, expected])));
      repo.aiTagSync.defer(null, 0);
    }
    assert.equal(await sync.tick(), false);
  });
});

test('an outage pauses the lane and costs no attempt, whenever it starts', async () => {
  const outages = [null, 401, 403, 408, 429, 500, 503].map(status => new ImmichApiError(`outage ${status}`, status));
  for (const outage of outages) for (const start of ['first write', 'split', 'after a refusal', 'check']) {
    const label = `${outage.message}, ${start}`;
    await fixture(async ({ seed, immich, sync, repo }) => {
      const photos = [1, 2, 3].map(n => seed(n)); const [refused, second] = photos;
      repo.db.prepare('UPDATE ai_tag_sync SET attempts=4').run(); // one failure would give up
      const refusal = new ImmichApiError('Not found or no tag.asset access', 400);
      // Answers to the writes in order; without one, Immich accepts the write.
      const answers = {
        'first write': [outage], split: [refusal, outage],
        'after a refusal': [refusal, refusal, outage], check: [refusal, refusal],
      }[start];
      const write = immich.tagAssetsBulk; let sent = 0;
      immich.tagAssetsBulk = async function (body) {
        const answer = answers[sent]; sent += 1;
        if (answer) throw answer;
        return write.call(this, body);
      };
      const { getAsset } = immich;
      immich.getAsset = async function (assetId) {
        if (start === 'check' && sent > 0 && assetId === second) throw outage;
        return getAsset.call(this, assetId);
      };
      await sync.tick();
      assert.equal(sent, start === 'check' ? 4 : answers.length, label);
      assert.deepEqual(rowsOf(repo), Object.fromEntries(photos.map(photo => [photo, ['pending', 4]])), label);
      assert.equal(repo.aiTagSync.status().lastError, outage.message, label);
      assert.ok(repo.aiTagSync.status().retryAfter > Date.now(), label);
      // Afterwards the round starts over, and only the refused photo is given up.
      immich.tagAssetsBulk = write; immich.getAsset = getAsset; refuseWrites(immich, [refused]);
      repo.aiTagSync.defer(null, 0); await sync.tick();
      assert.deepEqual(rowsOf(repo), { [refused]: ['failed', 5], [second]: ['written', 4], [photos[2]]: ['written', 4] }, label);
    });
  }
});

test('photos enriched again during the round keep their new place in the queue', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const [refused, renewed, plain] = [seed(1), seed(2), seed(3)];
    refuseWrites(immich, [refused]);
    immich.onWrite = () => { immich.onWrite = null; seed(1, ['ai/scene/water']); seed(2, ['ai/scene/water']); };
    await sync.tick();
    assert.deepEqual(rowsOf(repo), { [refused]: ['pending', 0], [renewed]: ['pending', 0], [plain]: ['written', 0] });
    repo.aiTagSync.defer(null, 0); await sync.tick();
    assert.deepEqual(rowsOf(repo), { [refused]: ['pending', 1], [renewed]: ['written', 0], [plain]: ['written', 0] });
    assert.deepEqual([...immich.photos.get(renewed)], ['ai/scene/water']);
  });
});

test('a refused repair after the check costs only its own photo an attempt', async () => {
  for (const kind of ['remove', 'add']) {
    await fixture(async ({ seed, immich, sync, repo }) => {
      const photos = [1, 2, 3].map(n => seed(n, kind === 'add' ? [SCENE] : []));
      if (kind === 'remove') for (const photo of photos) immich.photos.get(photo).add(OLD);
      const [refused, ...others] = photos;
      // Immich acknowledges the first write without applying it.
      const method = kind === 'add' ? 'tagAssetsBulk' : 'untagAssets'; const send = immich[method];
      immich[method] = async function (body) {
        this.calls.push([kind, body.assetIds, body.tagId ?? body.tagIds]);
        immich[method] = send; refuseWrites(immich, [refused]);
      };
      await sync.tick();
      assert.deepEqual(rowsOf(repo), { [refused]: ['pending', 1], [others[0]]: ['written', 0], [others[1]]: ['written', 0] }, kind);
      for (const photo of others) assert.deepEqual([...immich.photos.get(photo)], kind === 'add' ? [SCENE] : [], kind);
      assert.equal(repo.aiTagSync.status().lastError, 'Not found or no tag.asset access');
    });
  }
});

test('a refused photo, one that fails the check and one that disappears are each counted for themselves', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const [refused, inconsistent, gone, fine] = [seed(1), seed(2, []), seed(3), seed(4)];
    immich.photos.get(inconsistent).add(OLD); immich.dropRemoval = true;
    refuseWrites(immich, [refused]);
    const { getAsset } = immich; let away = false;
    immich.onWrite = () => { away = true; };
    immich.getAsset = async function (assetId) {
      if (away && assetId === gone) throw new ImmichApiError('Not found or no asset.read access', 400, `GET /assets/${assetId}`);
      return getAsset.call(this, assetId);
    };
    await sync.tick();
    assert.deepEqual(rowsOf(repo), { [refused]: ['pending', 1], [inconsistent]: ['pending', 1], [gone]: ['pending', 0], [fine]: ['written', 0] });
    const errors = Object.fromEntries(repo.db.prepare('SELECT asset_id, last_error FROM ai_tag_sync').all().map(row => [row.asset_id, row.last_error]));
    assert.equal(errors[refused], 'Not found or no tag.asset access');
    assert.match(errors[inconsistent], /Still present/);
    assert.equal(errors[fine], null);
  });
});

test('a round without a refusal sends each write once, for all its photos together', async () => {
  await fixture(async ({ seed, immich, sync, repo }) => {
    const [a, b, c, d] = [seed(1), seed(2), seed(3, []), seed(4, ['ai/scene/water'])];
    for (const photo of [a, c]) immich.photos.get(photo).add(OLD);
    await sync.tick();
    const reads = [a, b, c, d].map(photo => ['get', photo]);
    assert.deepEqual(immich.calls, [
      ...reads, ['list'], ['remove', [a, c], OLD], ['add', [a, b], [SCENE]], ['add', [d], ['ai/scene/water']], ...reads,
    ]);
    assert.equal(repo.aiTagSync.status().written, 4);
  });
});

test('a decision still ends at the first refused AI tag write, without asking photo by photo', async () => {
  for (const during of ['write', 'repair']) {
    await fixture(async ({ seed, immich, repo, review }) => {
      const photos = [seed(1), seed(2)]; repo.reviewListAdd(photos, 'test');
      for (const photo of photos) immich.photos.get(photo).add(OLD);
      const refuse = async function (body) {
        this.calls.push(['remove', body.assetIds, body.tagId]);
        throw new ImmichApiError('Not found or no tag.asset access', 400);
      };
      // Refuse the initial removal or the repair of a missing addition.
      if (during === 'write') immich.untagAssets = refuse;
      else {
        const write = immich.tagAssetsBulk;
        immich.tagAssetsBulk = async function (body) {
          if (!body.tagIds.includes(SCENE)) return write.call(this, body);
          this.calls.push(['add', body.assetIds, body.tagIds]);
          if (body.assetIds.length === 1) throw new ImmichApiError('Not found or no tag.asset access', 400);
        };
      }
      review.applyDecision({ action: 'approve', assetIds: photos });
      const job = repo.nextSyncJob();
      await assert.rejects(review.pushDecisionToImmich(job), { message: 'Not found or no tag.asset access', status: 400 });
      const aiWrites = writesOf(immich).filter(([, , tags]) => [tags].flat().some(tag => tag.startsWith('ai/')));
      assert.deepEqual(aiWrites, during === 'write' ? [['remove', photos, OLD]]
        : [['remove', photos, OLD], ['add', photos, [SCENE]], ['add', [photos[0]], [SCENE]]], during);
      assert.equal(repo.pendingSyncJobCount(), 1, during);
      assert.deepEqual(rowsOf(repo), { [photos[0]]: ['pending', 0], [photos[1]]: ['pending', 0] }, during);
    });
  }
});

test('a refused AI removal during Curate repair fails the whole decision without splitting it', async () => {
  await fixture(async ({ seed, immich, repo, review }) => {
    const photos = [seed(1, []), seed(2, [])];
    repo.reviewListAdd(photos, 'test');
    for (const photo of photos) immich.photos.get(photo).add(OLD);
    immich.dropRemoval = true;
    const remove = immich.untagAssets.bind(immich);
    immich.untagAssets = async body => {
      await remove(body);
      if (body.tagId === OLD) refuseWrites(immich, [photos[0]]);
    };
    review.applyDecision({ action: 'approve', assetIds: photos });
    await assert.rejects(review.pushDecisionToImmich(repo.nextSyncJob()), { status: 400 });
    assert.deepEqual(writesOf(immich).filter(([, , tag]) => tag === OLD), [
      ['remove', photos, OLD], ['remove', photos, OLD],
    ]);
    for (const photo of photos) assert.ok(repo.decisions.pendingFor(photo).length > 0);
  });
});

test('a Frame decision still sends no AI tags and fails on its own refused write', async () => {
  await fixture(async ({ seed, immich, repo, review }) => {
    const photo = seed(1); immich.photos.get(photo).add(OLD);
    refuseWrites(immich, [photo]);
    await assert.rejects(review.frameDecision(photo, 'frame_favorite'), { message: 'Not found or no tag.asset access', savedLocally: true });
    assert.deepEqual(writesOf(immich).map(([kind, ids]) => [kind, ids]), [['add', [photo]]]);
    assert.ok(writesOf(immich)[0][2].every(tag => tag.startsWith('frame/')));
    assert.deepEqual(rowsOf(repo), { [photo]: ['pending', 0] });
  });
});
