import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AiTagSyncService } from '../../src/enrich/aiTagSync.mjs';
import { CaptionWritebackService } from '../../src/enrich/captionWriteback.mjs';
import { DiscoveryIncompleteError, EnrichDiscovery } from '../../src/enrich/discovery.mjs';
import { EnrichJobRunner } from '../../src/enrich/jobRunner.mjs';
import { PhotoWriters } from '../../src/enrich/photoWriters.mjs';
import { Repository } from '../../src/enrich/repository.mjs';
import { ReviewService } from '../../src/enrich/reviewService.mjs';
import { runBatch } from '../../src/enrich/runner.mjs';
import { EnrichScheduler } from '../../src/enrich/scheduler.mjs';
import { TagWriteCoordinator } from '../../src/enrich/tagWriteCoordinator.mjs';
import { ImmichClient } from '../../src/immich.mjs';
import { getUserVersion } from '../../src/migrations.mjs';
import { REPO_ROOT, TO_SCHEMA_23, loadV1Taxonomy, sampleOutput } from '../enrich/helpers.mjs';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [mine, partner] = [90001, 90002].map(uuid);
const HOUR = 60 * 60 * 1000;
const START = Date.parse('2026-12-30T10:00:00Z');
const ADVICE = 'Confirm Tags is enabled for the API-key account, then retry.';

const photo = (n, ownerId) => ({ id: uuid(n), ownerId, type: 'IMAGE', visibility: 'timeline', isTrashed: false,
  isOffline: false, tags: [], fileCreatedAt: new Date(Date.UTC(2026, 0, 1) - n * 1000).toISOString(),
  updatedAt: '2026-06-01T00:00:00.000Z' });

// A synthetic library shared by two accounts, seen through one account's key.
function library(t, photos, { permissions = ['all'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ownership-upgrade-'));
  const path = join(dir, 'enrichment.sqlite');
  const calls = { search: [], analyzed: [], writes: [] };
  const clock = { now: START };
  const hooks = {};
  t.mock.method(Date, 'now', () => clock.now);
  const immich = new ImmichClient({ baseUrl: 'http://fixture.invalid/api', apiKey: 'synthetic-key', fetchImpl: async (input, init) => {
    const { pathname } = new URL(input);
    if (pathname === '/api/server/version') return Response.json({ major: 4, minor: 0, patch: 1 });
    if (pathname === '/api/api-keys/me') return Response.json({ permissions });
    if (pathname === '/api/users/me') return Response.json({ id: mine });
    const refused = () => Response.json({ message: 'Not found or no asset.update access' }, { status: 400 });
    if (pathname === '/api/tags/assets/search') {
      const { assetIds: [id] } = JSON.parse(init.body);
      return photos.find(p => p.id === id).ownerId === mine ? Response.json([]) : refused();
    }
    if (pathname === '/api/search/metadata') {
      const body = JSON.parse(init.body);
      calls.search.push(body);
      const answer = hooks.search?.(body);
      if (answer) return answer;
      const found = photos.filter(p => p.visibility === body.visibility
        && (!body.updatedAfter || Date.parse(p.updatedAt) >= Date.parse(body.updatedAfter)));
      const items = found.slice((body.page - 1) * body.size, body.page * body.size);
      return Response.json({ assets: { items, nextPage: body.page * body.size < found.length ? String(body.page + 1) : null } });
    }
    if (pathname.endsWith('/thumbnail')) return new Response('image', { headers: { 'content-type': 'image/jpeg' } });
    if ((init?.method ?? 'GET') !== 'GET') { calls.writes.push([init.method, pathname]); return refused(); }
    const found = photos.find(p => pathname === `/api/assets/${p.id}`);
    return found ? Response.json(found) : Response.json({ message: 'Not found' }, { status: 404 });
  } });
  const provider = { providerName: 'local_lmstudio', modelName: 'fixture',
    async analyzeImage(image) { calls.analyzed.push(image.assetId); return { normalizedOutput: sampleOutput() }; } };
  let repo;
  const open = () => {
    repo = new Repository(path);
    const result = repo.initSchema();
    repo.writers = new PhotoWriters(repo, immich);
    return result;
  };
  t.after(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  open();
  return {
    immich, calls, clock, hooks,
    get repo() { return repo; },
    // The two queue workers. A turn of the tag worker is what identifies the account.
    services() {
      const common = { repo, immich, config: { enrichEnabled: true, captionWriteback: true }, tagWrites: new TagWriteCoordinator() };
      const ai = new AiTagSyncService({ ...common,
        review: new ReviewService({ ...common, taxonomy: loadV1Taxonomy(), verifyDelayMs: 0 }) });
      ai.stopped = false;
      return { ai, captions: new CaptionWritebackService(common) };
    },
    counts() {
      const { ai, captions } = this.services();
      return [ai, captions].map(service => {
        const { waiting, failed, pending } = service.status();
        return { waiting, failed, pending };
      });
    },
    run(options = {}) {
      return runBatch({ repo, immich, provider, taxonomy: loadV1Taxonomy(), systemPrompt: 'fixture',
        userTemplate: '{approved_tags}', skipAnySuccessful: true, maxAnalyzed: 50, limit: 1000, ...options });
    },
    analyze(rows, { queue = true } = {}) {
      repo.transaction(() => {
        for (const { id } of rows) {
          repo.upsertAsset({ id });
          const run = repo.recordProcessingRun({ assetId: id, provider: 'local_lmstudio', model: 'fixture', promptVersion: 'v1',
            taxonomyVersion: 'v1', status: 'succeeded', normalizedOutput: { caption: 'Saved caption' } });
          if (!queue) continue;
          repo.aiTagSync.enqueue(id, run);
          repo.captionWritebackEnqueue([id]);
        }
      });
    },
    failWrites(rows) {
      for (const { id } of rows) {
        for (const table of ['ai_tag_sync', 'caption_writeback']) {
          repo.db.prepare(`UPDATE ${table} SET status='failed',attempts=5,last_error=? WHERE asset_id=?`).run(ADVICE, id);
        }
      }
    },
    // The full pass 1.3.1 did before the upgrade.
    async discover(options) {
      const discovery = new EnrichDiscovery(repo, immich, options);
      try { await discovery.prepare(); } finally { discovery.close(); }
    },
    state() {
      const row = repo.db.prepare('SELECT state_json FROM enrich_discovery').get();
      return row ? JSON.parse(row.state_json) : null;
    },
    // Everything a person or the queues rely on, without the new owner column.
    saved() {
      return Object.fromEntries(['assets', 'processing_runs', 'latest_success', 'caption_index', 'asset_tags', 'review_list',
        'manual_overrides', 'pending_sync_jobs', 'decision_intents', 'ai_tag_sync', 'ai_tag_sync_state', 'caption_writeback']
        .map(name => [name, repo.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()
          .map(({ owner_id: _, ...row }) => row)]));
    },
    // Close as 1.3.1 left it and open the same file with this Server.
    upgrade(before = '') {
      repo.db.exec(TO_SCHEMA_23 + before);
      calls.search.length = 0;
      return this.reopen();
    },
    reopen() { repo.close(); return open(); },
  };
}

const fullPages = lib => lib.calls.search.filter(body => body.type === 'IMAGE').map(body => body.page);
const TWO_WAIT = { waiting: 2, failed: 1, pending: 0 };
const ALL_FAILED = { waiting: 0, failed: 3, pending: 0 };

// One failure for the key's own account and two for the other account.
async function upgraded(t, options) {
  const photos = [photo(1, mine), photo(2, partner), photo(3, partner)];
  const lib = library(t, photos, options);
  lib.analyze(photos);
  lib.failWrites(photos);
  await lib.discover();
  assert.equal(lib.state().fullAt, START);
  lib.clock.now += HOUR;
  assert.deepEqual(lib.upgrade().applied, [24]);
  return { lib, photos };
}

test('the first library run after the upgrade does one full pass and leaves other accounts’ failures waiting', async t => {
  const { lib, photos } = await upgraded(t);
  assert.deepEqual(lib.calls.search, [], 'the migration reads nothing');
  await lib.services().ai.tick();
  assert.equal(lib.repo.mainUser, mine);
  assert.deepEqual(lib.counts(), [ALL_FAILED, ALL_FAILED]);

  photos.push(photo(4, mine)); // a new photo, so that the run has something to analyze
  await lib.run();
  assert.deepEqual(lib.counts(), [TWO_WAIT, TWO_WAIT]);
  assert.deepEqual(fullPages(lib), [1]);
  assert.deepEqual(lib.calls.analyzed, [uuid(4)]);
  for (const table of ['ai_tag_sync', 'caption_writeback']) {
    assert.deepEqual({ ...lib.repo.db.prepare(`SELECT asset_id,attempts,last_error FROM ${table} WHERE status='failed'`).get() },
      { asset_id: uuid(1), attempts: 5, last_error: ADVICE });
  }
  assert.equal(lib.state().fullAt, START + HOUR);

  // The ordinary 24-hour rule applies again.
  lib.calls.search.length = 0;
  lib.clock.now += 2 * HOUR;
  await lib.run();
  assert.deepEqual(fullPages(lib), []);
  assert.equal(lib.calls.search.length, 3);
  assert.equal(lib.state().fullAt, START + HOUR);
  lib.clock.now += 22 * HOUR;
  await lib.run();
  assert.deepEqual(fullPages(lib), [1]);
  assert.deepEqual(lib.calls.analyzed, [uuid(4)]);
  assert.deepEqual(lib.calls.writes, []);
});

test('Daily Enrich clears every old failure and its advice when all of them belong to another account', async t => {
  const photos = [photo(1, partner), photo(2, partner)];
  const lib = library(t, photos);
  lib.analyze(photos);
  lib.failWrites(photos);
  lib.repo.aiTagSync.defer(ADVICE, 0); // the queue-wide advice the Enrich page shows
  await lib.discover();
  lib.clock.now += HOUR;
  lib.upgrade();
  const { ai } = lib.services();
  await ai.tick();
  assert.equal(ai.status().lastError, ADVICE);
  const config = { enrichEnabled: true, enrichSchedule: { enabled: true, time: '00:00', timeZone: 'UTC', photoBudget: 10 },
    defaultProvider: 'local_lmstudio', providers: { local_lmstudio: { modelName: 'fixture', baseUrl: 'http://fixture.invalid/v1' } },
    promptsDir: join(REPO_ROOT, 'prompts'), promptVersion: 'v1', maxFailuresPerAsset: 2, imageSource: 'preview' };
  const runner = new EnrichJobRunner({ repo: lib.repo, immich: lib.immich, taxonomy: loadV1Taxonomy(), config });
  assert.equal(new EnrichScheduler({ runner, repo: lib.repo, config, log: () => {} }).tick(new Date(lib.clock.now)), true);
  await runner.runPromise;
  assert.equal(runner.status().error, null);
  assert.deepEqual(fullPages(lib), [1]);
  assert.deepEqual(lib.counts(), [{ waiting: 2, failed: 0, pending: 0 }, { waiting: 2, failed: 0, pending: 0 }]);
  assert.equal(ai.status().lastError, null);
});

test('failures turn to waiting when Server can only identify its account from the owners that pass learned', async t => {
  const { lib } = await upgraded(t, { permissions: ['asset.read', 'tag.read'] });
  const { ai } = lib.services();
  await ai.tick();
  await lib.run();
  assert.equal(lib.repo.mainUser, '');
  assert.deepEqual(lib.counts(), [ALL_FAILED, ALL_FAILED]);
  lib.clock.now += 61_000; // the next account check; no click
  await ai.tick();
  assert.equal(lib.repo.mainUser, mine);
  assert.deepEqual(lib.counts(), [TWO_WAIT, TWO_WAIT]);
  assert.deepEqual(fullPages(lib), [1]);
});

test('a run on a fixed list of photos leaves the full pass due for the next library run', async t => {
  const { lib } = await upgraded(t);
  await lib.run({ assetIds: [uuid(1), uuid(2)] });
  assert.deepEqual(lib.calls.search, []);
  assert.equal(lib.state(), null);
  await lib.run();
  assert.deepEqual(fullPages(lib), [1]);
  assert.deepEqual(lib.calls.analyzed, []);
});

for (const kind of ['full', 'delta']) {
  test(`a ${kind} pass 1.3.1 left unfinished is dropped and the next library run reads every page`, async t => {
    const photos = Array.from({ length: 1002 }, (_, n) => photo(n, n < 2 ? partner : mine));
    const lib = library(t, photos);
    lib.analyze(photos, { queue: false });
    lib.analyze(photos.slice(0, 3));
    lib.failWrites(photos.slice(0, 3));
    if (kind === 'full') await assert.rejects(lib.discover({ maxPages: 1 }), DiscoveryIncompleteError);
    else {
      await lib.discover();
      lib.hooks.search = body => body.visibility === 'archive' && new Response('', { status: 503 });
      await assert.rejects(lib.discover());
      lib.hooks.search = null;
    }
    assert.equal(lib.state().scan.kind, kind);
    lib.clock.now += HOUR;
    lib.upgrade();
    await lib.services().ai.tick();
    await lib.run();
    // The other account's photos are on page 1, which 1.3.1 had already read.
    assert.deepEqual(fullPages(lib), [1, 2]);
    assert.deepEqual(lib.counts(), [TWO_WAIT, TWO_WAIT]);
    assert.equal(lib.state().scan, null);
    assert.equal(lib.state().fullAt, START + HOUR);
    assert.deepEqual(lib.calls.analyzed, []);
  });
}

for (const [how, interrupt] of Object.entries({
  cancelled: (lib, stop) => body => { if (body.page === 2) stop(); },
  'timed out': lib => body => { if (body.page === 1) lib.clock.now += 11 * 60_000; },
  failed: () => body => body.page === 2 && new Response('', { status: 503 }),
})) {
  test(`a first pass that is ${how} halfway changes no result or queue and still ends as one full pass`, async t => {
    const photos = Array.from({ length: 1002 }, (_, n) => photo(n, n < 2 ? partner : mine));
    const lib = library(t, photos);
    lib.analyze(photos, { queue: false });
    lib.analyze(photos.slice(0, 5));
    lib.failWrites(photos.slice(0, 3)); // 3 and 4 stay pending
    lib.repo.recordProcessingRun({ assetId: uuid(3), provider: 'local_lmstudio', model: 'other', promptVersion: 'v1',
      taxonomyVersion: 'v1', status: 'failed' });
    lib.repo.reviewListAdd([uuid(3), uuid(4)], 'test');
    lib.repo.recordDecision({ assetIds: [uuid(3)], action: 'approve', addTags: ['frame/eligible'], removeTags: [] });
    await lib.discover();
    const before = lib.saved();
    assert.equal(before.processing_runs.length, 1008);
    assert.ok(before.pending_sync_jobs.length && before.manual_overrides.length && before.review_list.length);
    lib.clock.now += HOUR;
    lib.upgrade();
    assert.deepEqual(lib.saved(), before, 'the migration');
    await lib.repo.writers.identify(lib.immich);
    assert.equal(lib.repo.mainUser, mine);

    let stopped = false;
    lib.hooks.search = interrupt(lib, () => { stopped = true; });
    const first = lib.run({ shouldStop: () => stopped });
    if (how === 'cancelled') await first; else await assert.rejects(first);
    assert.equal(lib.state().fullAt, null);
    assert.deepEqual(lib.state().scan, { ...lib.state().scan, kind: 'full', page: 2 });
    assert.equal(lib.repo.db.prepare('SELECT COUNT(*) n FROM enrich_inventory').get().n, 0);
    assert.deepEqual(lib.saved(), before, 'half a pass');

    lib.hooks.search = null;
    lib.calls.search.length = 0;
    lib.clock.now += HOUR;
    const finished = lib.clock.now;
    await lib.run();
    assert.deepEqual(fullPages(lib), [2], 'resumes after the saved page');
    assert.equal(lib.state().fullAt, finished);
    assert.equal(lib.repo.db.prepare('SELECT COUNT(*) n FROM enrich_inventory').get().n, 1002);
    const after = lib.saved();
    for (const table of ['ai_tag_sync', 'caption_writeback']) {
      const moved = row => row.status === 'failed' && [uuid(0), uuid(1)].includes(row.asset_id);
      assert.equal(before[table].filter(moved).length, 2);
      assert.deepEqual(after[table], before[table].map(row => moved(row)
        ? { ...row, status: 'pending', attempts: 0, last_error: null } : row));
      delete after[table]; delete before[table];
    }
    assert.deepEqual(after, before, 'the finished pass');

    lib.calls.search.length = 0;
    lib.clock.now += HOUR;
    await lib.run();
    assert.deepEqual(fullPages(lib), []);
    assert.equal(lib.state().fullAt, finished);
    assert.deepEqual(lib.calls.analyzed, []);
  });
}

for (const [name, before, applied = [24]] of [
  ['schema 23 with a finished pass', ''],
  ['schema 22 with a finished pass', 'PRAGMA user_version = 22;', [23, 24]],
  ['schema 12 with a finished pass', 'PRAGMA user_version = 12;', [23, 24]],
  ['schema 23 that never ran discovery', 'DELETE FROM enrich_discovery;'],
  ['schema 23 without the discovery tables',
    'DROP TABLE enrich_discovery; DROP TABLE enrich_inventory; DROP TABLE enrich_inventory_stage;'],
  ['unreadable state', "UPDATE enrich_discovery SET state_json='{\"ready\":';"],
  ['empty state', "UPDATE enrich_discovery SET state_json='';"],
  ['state that is not an object', "UPDATE enrich_discovery SET state_json='null';"],
  ['another connection', "UPDATE enrich_discovery SET source_key='other';"],
  ['a lease 1.3.1 did not release', `UPDATE enrich_discovery SET lease='old',lease_until=${START + 2 * HOUR};`],
]) {
  test(`migration 24 starts from ${name} and the first library run does one full pass`, async t => {
    const lib = library(t, [photo(1, mine)]);
    lib.analyze([photo(1, mine)]);
    await lib.discover();
    lib.clock.now += HOUR;
    assert.deepEqual(lib.upgrade(before).applied, applied);
    assert.equal(getUserVersion(lib.repo.db), 24);
    assert.equal(lib.state(), null);
    await lib.run();
    assert.deepEqual(fullPages(lib), [1]);
    lib.calls.search.length = 0;
    await lib.run();
    assert.deepEqual(fullPages(lib), []);
    assert.deepEqual(lib.reopen().applied, []);
    assert.equal(lib.state().fullAt, START + HOUR, 'a restart keeps the finished pass');
    assert.deepEqual(lib.calls.analyzed, []);
  });
}

test('a fresh install and a database already at schema 24 keep the ordinary rule', async t => {
  const lib = library(t, [photo(1, mine)]);
  assert.equal(lib.state(), null);
  await lib.run();
  assert.deepEqual(fullPages(lib), [1]);
  lib.calls.search.length = 0;
  lib.clock.now += HOUR;
  assert.deepEqual(lib.reopen().applied, []);
  await lib.run();
  assert.deepEqual(fullPages(lib), []);
  assert.equal(lib.state().fullAt, START);
});
