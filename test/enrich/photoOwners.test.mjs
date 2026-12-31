import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { Repository } from '../../src/enrich/repository.mjs';
import { PhotoWriters, beginPhotoWrite } from '../../src/enrich/photoWriters.mjs';
import { ReviewService } from '../../src/enrich/reviewService.mjs';
import { TagWriteCoordinator } from '../../src/enrich/tagWriteCoordinator.mjs';
import { AiTagSyncService } from '../../src/enrich/aiTagSync.mjs';
import { CaptionWritebackService } from '../../src/enrich/captionWriteback.mjs';
import { EnrichDiscovery } from '../../src/enrich/discovery.mjs';
import { runBatch } from '../../src/enrich/runner.mjs';
import { backfillAssetVisuals } from '../../src/enrich/visualBackfill.mjs';
import { ImmichApiError } from '../../src/immich.mjs';
import { resolveSliceAssetIds, searchCitiesPage } from '../../src/routes/insights.mjs';
import { createVoiceRoutes } from '../../src/routes/voice.mjs';
import { loadV1Taxonomy, sampleOutput } from './helpers.mjs';

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [main, partnerA, partnerB] = [10001, 10002, 10003].map(uuid);
const [one, two, three] = [1, 2, 3].map(uuid);
const user = id => ({ id, name: 'private-field', email: 'private-field' });
const album = id => ({ albumUsers: [{ role: 'owner', user: user(id) }] });
const tag = value => ({ value, id: value });
const tagPermissions = ['asset.read', 'tag.read'];
const invisible = () => new ImmichApiError('Not found or no asset.read access', 400);
const refused = () => new ImmichApiError('Not found or no asset.update access', 400);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'photo-owners-'));
  const repo = new Repository(join(root, 'enrichment.sqlite'));
  repo.initSchema();
  t.after(() => { repo.close(); rmSync(root, { recursive: true, force: true }); });
  const calls = [], photos = new Map();
  const ids = new Map([['first', main], ['second', partnerA]]);
  const remote = {
    baseUrl: 'https://old.invalid', apiKey: 'first', permissions: ['user.read'], albums: [],
    async requestJson(path, opts) {
      calls.push(path);
      if (path === '/server/version') return { major: 4, minor: 0, patch: 1 };
      if (path === '/api-keys/me') return { permissions: this.permissions };
      if (path === '/users/me') return user(ids.get(this.apiKey));
      if (path === '/albums?isOwned=true') return this.albums;
      if (path === '/tags/assets/search') {
        if (photos.get(opts.body.assetIds[0]).ownerId !== ids.get(this.apiKey)) throw refused();
        return [];
      }
      throw Error('Unexpected request');
    },
    async getAsset(id) {
      calls.push(['read', id]);
      const photo = photos.get(id);
      if (!photo) throw invisible();
      return { ...photo, tags: [...photo.tags].map(tag) };
    },
    async listTags() {
      calls.push('list');
      return ['frame/eligible','frame/never-show','frame/favorite','frame/reviewed','ai/demo'].map(tag);
    },
    async tagAssetsBulk({ assetIds, tagIds }) {
      calls.push(['add', this.baseUrl, this.apiKey, assetIds]);
      let count = 0;
      for (const id of assetIds) {
        const p = photos.get(id);
        if (p.ownerId !== ids.get(this.apiKey)) continue;
        if (tagIds.some(name => !p.tags.has(name))) count++;
        for (const name of tagIds) p.tags.add(name);
      }
      return { count };
    },
    async untagAssets({ assetIds, tagId }) {
      calls.push(['remove', this.baseUrl, this.apiKey, assetIds]);
      for (const id of assetIds) if (photos.get(id).ownerId === ids.get(this.apiKey)) photos.get(id).tags.delete(tagId);
    },
    async assetUpdateMethod() { return 'PATCH'; },
    async updateAsset(id, { description }) {
      calls.push(['caption', id]);
      if (photos.get(id).ownerId !== ids.get(this.apiKey)) throw refused();
      photos.get(id).exifInfo = { description };
    },
  };
  repo.writers = new PhotoWriters(repo, remote);
  const config = { enrichEnabled: true, captionWriteback: true };
  const tagWrites = new TagWriteCoordinator();
  const common = { repo, immich: remote, config, tagWrites };
  const review = new ReviewService({ ...common, taxonomy: loadV1Taxonomy(), verifyDelayMs: 0 });
  const ai = new AiTagSyncService({ ...common, review });
  ai.stopped = false;
  const captions = new CaptionWritebackService(common);
  function seed(id, owner, known = true) {
    const photo = { id, ownerId: owner, type: 'IMAGE', visibility: 'timeline', isTrashed: false,
      isOffline: false, tags: new Set(), updatedAt: '2026-01-01T00:00:00Z' };
    photos.set(id, photo);
    repo.upsertAsset({ id, ownerId: known ? owner : undefined });
    repo.reviewListAdd([id], 'test');
    return photo;
  }
  function queue(id, caption = true) {
    const run = repo.recordProcessingRun({ assetId: id, provider: 'test', model: 'test', promptVersion: 'v1',
      taxonomyVersion: 'v1', status: 'succeeded', normalizedOutput: { caption: 'Test description' } });
    repo.replaceAssetTags({ assetId: id, decisions: [{ tag: 'ai/demo', source: 'ai', confidence: 1, reason: 'test' }],
      model: 'test', taxonomyVersion: 'v1' });
    repo.aiTagSync.enqueue(id, run);
    if (caption) repo.captionWritebackEnqueue([id]);
  }
  async function drain() {
    for (let i = 0; i < 20; i++) {
      const job = repo.nextSyncJob();
      if (!job) return;
      try { await review.pushDecisionToImmich(job); }
      catch (error) { if (error.code === 'decision_sync_changed') continue; throw error; }
      repo.completeSyncJob(job.id);
    }
    assert.fail('Queue did not drain');
  }
  return { repo, remote, review, ai, captions, seed, queue, photos, calls, drain,
    identify: () => beginPhotoWrite(repo, remote) };
}

test('identity uses only the authorized read, prefers a unanimous owned album and otherwise tests one available photo per owner', async t => {
  const f = fixture(t);
  const { remote, calls, repo } = f;
  f.seed(one, partnerA); f.seed(two, main); f.seed(three, partnerA);
  for (const permissions of [['all'], ['user.read']]) {
    remote.permissions = permissions; repo.writers.reset(); calls.length = 0;
    await Promise.all([f.identify(), f.identify()]);
    assert.equal(repo.mainUser, main);
    assert.deepEqual(calls, ['/server/version', '/api-keys/me', '/users/me']);
  }
  remote.permissions = ['album.read', ...tagPermissions];
  remote.albums = [album(main), album(main)];
  repo.writers.reset(); calls.length = 0;
  await f.identify();
  assert.equal(repo.mainUser, main);
  assert.deepEqual(calls, ['/server/version', '/api-keys/me', '/albums?isOwned=true']);
  assert.doesNotMatch(JSON.stringify(f.review.syncStatus()), /private-field|first|00000000/);
  remote.albums = []; remote.apiKey = 'second'; calls.length = 0;
  await f.identify();
  assert.equal(repo.mainUser, partnerA);
  assert.deepEqual(calls.filter(Array.isArray), [['read', two], ['read', one]]);
  assert.equal(calls.filter(c => c === '/tags/assets/search').length, 2);
});

test('ambiguous albums, a shared album excluded by the filter, and invalid identity answers never identify a user', async t => {
  const f = fixture(t);
  const { repo, remote } = f;
  remote.permissions = ['album.read'];
  for (const albums of [[], null, [album(main),album(partnerA)], [album(main),{}], [album('')],
    [{ albumUsers: [...album(main).albumUsers, ...album(partnerB).albumUsers] }]]) {
    remote.albums = albums; repo.writers.reset();
    await f.identify(); assert.equal(repo.mainUser, '');
    assert.equal(f.ai.status().needsUserRead, true);
  }
  const ask = remote.requestJson;
  remote.permissions = ['all'];
  for (const [target, value] of [['/server/version', null], ['/api-keys/me', {}], ['/users/me', user('invalid')],
    ['/users/me', new ImmichApiError('private-field', 403)], ['/users/me', Error('private-field')]]) {
    remote.requestJson = async function(path, opts) {
      if (path !== target) return ask.call(this, path, opts);
      if (value instanceof Error) throw value;
      return value;
    };
    repo.writers.reset(); await f.identify();
    assert.equal(repo.mainUser, '');
    assert.equal(f.ai.status().needsUserRead, false);
    assert.doesNotMatch(JSON.stringify(f.ai.status()), /private-field|first/);
  }
});

test('identification rotates past unavailable samples on later attempts, one photo per owner per minute', async t => {
  const f = fixture(t);
  f.remote.permissions = tagPermissions;
  f.seed(one, main).isTrashed = true;
  f.seed(two, main);
  f.seed(three, main);
  f.seed(uuid(4), partnerA);
  f.photos.delete(two);
  // A stale caption and a parked Curate job must not pin the choice either.
  f.repo.captionWritebackEnqueue([one]);
  f.repo.captionWritebackMark(one, { status: 'skipped' });
  f.repo.deadLetterSyncJob(f.repo.enqueueDecisionSync({ assetIds: [two], action: 'approve',
    addTags: ['frame/eligible'], removeTags: [] }), 'missing');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const expected of [one, two, three]) {
    f.calls.length = 0;
    await f.identify();
    await f.identify();
    assert.deepEqual(f.calls.filter(Array.isArray).map(c => c[1]),
      expected === three ? [three] : [expected, uuid(4)]);
    assert.equal(f.calls.filter(c => c === '/tags/assets/search').length, 1);
    assert.equal(f.repo.mainUser, expected === three ? main : '');
    now += 60_001;
  }
});

test('a transient identity error never asks for permission, and an empty first sample gets one idle retry', async t => {
  const f = fixture(t);
  const ask = f.remote.requestJson;
  for (const target of ['/api-keys/me', '/users/me', '/albums?isOwned=true']) {
    f.remote.permissions = target.includes('albums') ? ['album.read'] : ['all'];
    f.remote.requestJson = async function(path, opts) {
      if (path === target) throw new ImmichApiError('outage', 503);
      return ask.call(this, path, opts);
    };
    f.repo.writers.reset();
    await f.identify();
    assert.equal(f.review.syncStatus().needsUserRead, false);
  }
  f.repo.writers.reset();
  f.remote.permissions = tagPermissions;
  f.remote.requestJson = ask;
  f.calls.length = 0;
  f.seed(one, main, false);
  f.review.applyDecision({ action: 'approve', assetIds: [one] });
  await f.drain();
  assert.equal(f.repo.assetOwner(one), main);
  assert.equal(f.repo.mainUser, '');
  assert.equal(f.review.syncStatus().needsUserRead, false, 'wait for the newly learned owner before suggesting a grant');
  assert.equal(f.calls.filter(c => c === '/server/version').length, 1);
  const later = Date.now() + 60_001;
  t.mock.method(Date, 'now', () => later);
  f.review.startSyncWorker();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.repo.mainUser, main);
    assert.equal(f.review.syncStatus().needsUserRead, false);
    assert.equal(f.calls.filter(c => c === '/server/version').length, 2);
    assert.equal(f.calls.filter(c => c[0] === 'add').length, 1);
  } finally { await f.review.stopSyncWorker(); }
});

test('identity retries reuse readable samples, recheck access and notice newly observed owners', async t => {
  const f = fixture(t);
  f.remote.permissions = tagPermissions;
  f.seed(one, partnerA);
  const scans = t.mock.method(f.repo, 'ownerSamples');
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 3; i++) {
    await f.identify();
    assert.equal(f.repo.mainUser, '');
    now += 60_001;
  }
  assert.equal(f.calls.filter(c => c === '/tags/assets/search').length, 3);
  assert.equal(scans.mock.callCount(), 1);
  f.seed(two, main);
  await f.identify();
  assert.equal(f.repo.mainUser, main);
});

test('the idle worker can identify the unchanged key after a newly observed grant', async t => {
  const f = fixture(t);
  f.remote.permissions = tagPermissions;
  f.seed(one, partnerA);
  await f.identify();
  assert.equal(f.review.syncStatus().needsUserRead, true);
  f.remote.permissions = ['user.read'];
  f.repo.writers.observePermissions(f.remote.permissions);
  assert.equal(f.review.syncStatus().needsUserRead, false);
  assert.equal(f.repo.mainUser, '', 'the permission alone does not prove identity');
  assert.equal(f.repo.writers.idleRetryDue, false);
  const later = Date.now() + 60_001;
  t.mock.method(Date, 'now', () => later);
  f.review.startSyncWorker();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.repo.mainUser, main);
    assert.equal(f.calls.filter(c => c === '/users/me').length, 1);
  } finally { await f.review.stopSyncWorker(); }
});

test('with no photo to try after the idle retry, suggest user.read and stop probing until more work arrives', async t => {
  const f = fixture(t);
  f.remote.permissions = tagPermissions;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await f.identify();
  assert.equal(f.repo.writers.idleRetryDue, false);
  now += 60_001;
  assert.equal(f.repo.writers.idleRetryDue, true);
  await f.identify();
  now += 60_001;
  assert.equal(f.repo.writers.idleRetryDue, false);
  assert.equal(f.review.syncStatus().needsUserRead, true);
});

test('unknown user retries at most once per minute, skips unavailable photos and ignores stale key and address answers', async t => {
  const f = fixture(t);
  const { remote, calls, repo } = f;
  remote.permissions = tagPermissions;
  const photo = f.seed(one, main);
  for (const changes of [{ isTrashed:true }, { visibility:'locked' }, { isOffline:true }, { id:two }, { ownerId:partnerB }]) {
    f.photos.set(one, { ...photo, ...changes });
    repo.writers.reset(); calls.length = 0;
    await f.identify(); await f.identify();
    assert.equal(repo.mainUser, '');
    assert.equal(calls.filter(c => c === '/server/version').length, 1);
    assert.ok(!calls.includes('/tags/assets/search'));
  }
  f.photos.delete(one); repo.writers.reset(); await f.identify(); assert.equal(repo.mainUser,'');
  f.photos.set(one, photo);
  const ask = remote.requestJson;
  for (const field of ['apiKey','baseUrl']) {
    remote.requestJson = async function(path, opts) {
      if (path === '/tags/assets/search') { remote[field] += 'x'; return []; }
      return ask.call(this, path, opts);
    };
    repo.writers.reset();
    const write = await f.identify();
    assert.ok(!write.current()); assert.equal(repo.mainUser, '');
  }
  remote.requestJson = async () => ({ major:3, minor:4, patch:0 });
  repo.writers.reset();
  assert.equal((await f.identify()).enabled, false);
  assert.equal(f.ai.status().needsUserRead, false);
});

test('AI and caption queues copy owners in either order, on requeue, backfill and normal discovery, and recover failures', async t => {
  const f = fixture(t);
  const { repo, remote } = f;
  for (const [id, known] of [[one,true],[two,false],[three,false]]) {
    f.seed(id, partnerA, known); f.queue(id, false);
  }
  repo.captionWritebackEnqueue([one,two]);
  assert.equal(repo.captionWritebackBackfill(),1);
  repo.upsertAsset({ id:two, ownerId:partnerA });
  repo.upsertAsset({ id:two });
  for (const table of ['ai_tag_sync','caption_writeback']) {
    repo.db.exec(`UPDATE ${table} SET status='failed',attempts=5,last_error='refusal'`);
  }
  await f.identify();
  assert.equal(f.ai.status().waiting,2);
  assert.equal(f.captions.status().failed,1);
  let pages = 0;
  remote.searchMetadata = async () => ({ assets: { items: pages++ ? [] : [...f.photos.values()], nextPage:null } });
  const discovery = new EnrichDiscovery(repo, remote);
  try { await discovery.prepare(); } finally { discovery.close(); }
  assert.equal(pages,4);
  assert.equal(f.ai.status().waiting,3); assert.equal(f.captions.status().waiting,3);
  repo.aiTagSync.enqueue(three,99);
  repo.captionWritebackMark(two,{status:'failed'}); repo.captionWritebackEnqueue([two]);
  for (const table of ['ai_tag_sync','caption_writeback']) {
    assert.equal(repo.db.prepare(`SELECT COUNT(*) n FROM ${table} q JOIN assets a USING(asset_id)
      WHERE q.owner_id=a.owner_id AND a.owner_id=? AND q.status='pending' AND q.attempts=0`).get(partnerA).n,3);
  }
  const orphan = uuid(4);
  f.photos.set(orphan, { ...f.photos.get(two), id:orphan });
  repo.captionWritebackEnqueue([orphan]);
  await f.captions.pushOne({assetId:orphan,caption:'Test'});
  assert.equal(repo.captionOwner(orphan),partnerA);
  assert.equal(f.captions.status().waiting,4);
});

test('Insights and visual backfill fill missing owners without exposing them in grid JSON', async t => {
  const f = fixture(t);
  f.seed(one, partnerA, false);
  f.seed(two, partnerB, false);
  const filters = { cities: ['Sample'] };
  const immich = { searchMetadata: async () => ({ assets: { items: [{ id: one, ownerId: partnerA }], nextPage: null } }) };
  const grid = await searchCitiesPage({ immich, filters, size: 10 });
  assert.equal(grid.items[0].id, one);
  assert.ok(!JSON.stringify(grid).includes(partnerA));
  const slice = await resolveSliceAssetIds({ immich, rawFilters: filters });
  f.repo.refreshAssets(f.repo.changedAssets(slice.assets));
  assert.equal(f.repo.assetOwner(one), partnerA);
  assert.deepEqual(f.repo.changedAssets(slice.assets), []);
  immich.searchMetadata = async () => ({ assets: { items: [{ id: two, ownerId: partnerB }], nextPage: null } });
  await backfillAssetVisuals({ repo: f.repo, immich });
  assert.equal(f.repo.assetOwner(two), partnerB);
});

test('inline Enrich publishes only writable tags and queues the other owner without repeating analysis', async t => {
  const f = fixture(t);
  f.seed(one, main);
  f.seed(two, partnerA);
  f.remote.getAssetThumbnail = async () => ({ data: Buffer.from('synthetic'), contentType: 'image/jpeg' });
  f.remote.upsertTags = async names => names.map(tag);
  const provider = { providerName: 'local_lmstudio', modelName: 'fixture',
    async analyzeImage() { return { rawOutput: {}, normalizedOutput: sampleOutput() }; } };
  const { counters } = await runBatch({ repo: f.repo, immich: f.remote, provider, assetIds: [one, two],
    taxonomy: loadV1Taxonomy(), systemPrompt: 'test', userTemplate: '{approved_tags}', applyTags: true, dryRun: false });
  assert.equal(counters.succeeded, 2);
  assert.deepEqual(f.calls.filter(c => c[0] === 'add').map(c => c[3]), [[one]]);
  assert.equal(f.ai.status().waiting, 1);
  assert.equal(f.ai.status().pending, 0);
  assert.equal(await f.ai.tick(), false);
});

test('1,000 older waiting items leave all ten writable photos in the first AI and caption batches', async t => {
  const f = fixture(t);
  const { repo, ai, captions } = f;
  repo.transaction(() => {
    for(let i=1;i<=1000;i++) {
      repo.upsertAsset({id:uuid(i),ownerId:i%2?partnerA:partnerB});
      repo.aiTagSync.enqueue(uuid(i),i); repo.captionWritebackEnqueue([uuid(i)]);
    }
    for(let i=1001;i<=1010;i++) { f.seed(uuid(i),main); f.queue(uuid(i)); }
  });
  await ai.tick();
  for (const item of repo.captionWritebackNext()) await captions.pushOne(item);
  for (const service of [ai,captions]) {
    const {pending,waiting,failed,written}=service.status();
    assert.deepEqual([pending,waiting,failed,written],[0,1000,0,10]);
  }
  assert.equal(repo.aiTagSync.retryAfter(),0);
  assert.equal(await ai.tick(),false);
  for(const table of ['ai_tag_sync','caption_writeback']) {
    assert.equal(repo.db.prepare(`SELECT SUM(attempts) n FROM ${table}`).get().n,0);
  }
});

test('recovering partner failures clears the idle AI error without hiding a writable queue problem', async t => {
  const f = fixture(t);
  f.seed(one, partnerA);
  f.queue(one, false);
  f.repo.db.exec("UPDATE ai_tag_sync SET status='failed', attempts=5, last_error='refused'");
  f.repo.aiTagSync.defer('old refusal', Date.now() - 1);
  assert.equal(await f.ai.tick(), false);
  const { waiting, failed, lastError, retryAfter } = f.ai.status();
  assert.deepEqual([waiting, failed, lastError, retryAfter], [1, 0, null, 0]);
  f.seed(two, main);
  f.queue(two, false);
  f.repo.aiTagSync.defer('still offline', Date.now() + 10000);
  f.repo.recoverWaiting();
  assert.equal(f.ai.status().lastError, 'still offline');
  assert.ok(f.ai.status().retryAfter > Date.now());
});

test('three owners share one decision, both other accounts wait and a key change releases only its owner', async t => {
  const f = fixture(t);
  const { repo, review, ai, captions, remote, calls } = f;
  f.seed(one, main); f.seed(two, partnerA); f.seed(three, partnerB, false);
  for (const id of [one,two,three]) f.queue(id);
  await f.identify();
  const { receipt } = review.applyDecision({action:'approve',assetIds:[one,two,three]});
  assert.equal(repo.pendingSyncJobCount(),2);
  await ai.tick();
  for (const item of repo.captionWritebackNext()) await captions.pushOne(item);
  await f.drain();
  const status = repo.decisions.status(receipt.operationId);
  assert.deepEqual([status.sync,status.synced,status.pending,status.waiting],['waiting',1,0,2]);
  assert.deepEqual(repo.db.prepare('SELECT owner_id FROM pending_sync_jobs ORDER BY owner_id').all().map(r=>r.owner_id),
    [partnerA,partnerB]);
  assert.equal(review.syncStatus().waiting,2);
  assert.equal(review.syncStatus().pending,0);
  assert.equal(ai.status().waiting,2);
  assert.equal(captions.status().waiting,2);
  assert.equal(repo.aiTagSync.retryAfter(),0);
  assert.ok(f.photos.get(one).tags.has('frame/eligible'));
  assert.deepEqual([...f.photos.get(two).tags],[]);
  assert.deepEqual([...f.photos.get(three).tags],[]);
  calls.length = 0;
  remote.apiKey = 'second';
  await ai.tick();
  for (const item of repo.captionWritebackNext()) await captions.pushOne(item);
  await f.drain();
  assert.deepEqual([...f.photos.get(two).tags].sort(),['ai/demo','frame/eligible']);
  assert.equal(review.syncStatus().waiting,1);
  assert.equal(ai.status().waiting,1);
  assert.equal(captions.status().waiting,1);
  assert.deepEqual([...f.photos.get(three).tags],[]);
  assert.ok(calls.filter(Array.isArray).every(call => [call.at(-1)].flat().every(id => id===two)));
});

test('a retried legacy slice splits before writing, links every job, and preserves owners when parking individual photos', async t => {
  const f = fixture(t);
  const { repo, review, calls } = f;
  f.seed(one,main,false); f.seed(two,partnerA,false); f.seed(three,partnerB,false);
  const {receipt} = review.applyDecision({action:'approve',assetIds:[one,two,three]});
  const job = repo.nextSyncJob();
  repo.deadLetterSyncJob(job.id,'old refusal');
  assert.equal(repo.decisions.status(receipt.operationId).sync,'failed');
  review.retryDeadSyncJobs(job.id);
  await assert.rejects(review.pushDecisionToImmich(repo.nextSyncJob()),{code:'decision_sync_changed'});
  assert.ok(!calls.some(c => c[0]==='add' || c[0]==='remove'));
  assert.equal(repo.db.prepare('SELECT COUNT(*) n FROM decision_sync_links WHERE operation_id=?').get(receipt.operationId).n,3);
  await f.drain();
  assert.equal(repo.decisions.status(receipt.operationId).waiting,2);
  f.seed(uuid(4),main); f.seed(uuid(5),main);
  review.applyDecision({action:'approve',assetIds:[uuid(4),uuid(5)]});
  repo.deadLetterSyncJobAssets(repo.nextSyncJob().id,[uuid(4)],'offline');
  assert.equal(repo.syncJobOwner(repo.deadSyncJobs()[0].id),main);
  assert.equal(repo.syncJobOwner(repo.nextSyncJob().id),main);
});

test('waiting jobs never use writable capacity, even when either backlog is full', async t => {
  const f = fixture(t);
  f.seed(one,main); f.seed(two,partnerA);
  await f.identify();
  const enqueue = owner => f.repo.enqueueDecisionSync({assetIds:Array.from({length:10000},(_,i)=>uuid(i)),
    addTags:['frame/eligible'],removeTags:[],action:'approve',owner});
  enqueue(partnerA);
  assert.equal(f.review.syncStatus().waiting,10000);
  enqueue(main);
  assert.throws(()=>f.review.applyDecision({action:'approve',assetIds:[one]}),{code:'review_sync_backlog_full'});
  f.review.applyDecision({action:'approve',assetIds:[two]});
  assert.equal(f.review.syncStatus().waiting,10001);
});

test('a restart forgets the key owner and restores the ordinary limit until identification succeeds', async t => {
  const f = fixture(t);
  f.seed(one, main);
  await f.identify();
  f.repo.enqueueDecisionSync({ assetIds: Array.from({ length: 10000 }, (_, i) => uuid(i + 2)),
    addTags: ['frame/eligible'], removeTags: [], action: 'approve', owner: partnerA });
  assert.equal(f.review.syncStatus().waiting, 10000);
  const ask = f.remote.requestJson;
  f.remote.requestJson = async () => { throw new ImmichApiError('offline'); };
  f.repo.writers = new PhotoWriters(f.repo, f.remote);
  await f.identify();
  assert.equal(f.repo.mainUser, '');
  assert.equal(f.review.syncStatus().waiting, 0);
  assert.throws(() => f.review.applyDecision({ action: 'approve', assetIds: [one] }),
    { code: 'review_sync_backlog_full' });
  f.remote.requestJson = ask;
  const later = Date.now() + 60_001;
  t.mock.method(Date, 'now', () => later);
  await f.identify();
  assert.equal(f.review.syncStatus().waiting, 10000);
  f.review.applyDecision({ action: 'approve', assetIds: [one] });
  assert.deepEqual(f.repo.nextSyncJob().assetIds, [one]);
});

test('a single-owner split drops old failures and gives the owner a fresh attempt budget', async t => {
  const f = fixture(t);
  f.seed(one, partnerA, false);
  f.review.applyDecision({ action: 'approve', assetIds: [one] });
  const job = f.repo.nextSyncJob();
  for (let i = 0; i < 9; i++) f.repo.recordSyncJobFailure(job.id, 'old refusal');
  await assert.rejects(f.review.pushDecisionToImmich(f.repo.nextSyncJob()), { code: 'decision_sync_changed' });
  assert.equal(f.review.syncStatus().waiting, 1);
  f.remote.apiKey = 'second';
  await f.identify();
  const next = f.repo.nextSyncJob();
  assert.deepEqual([next.id, next.attempts, next.lastError], [job.id, 0, null]);
  assert.equal(f.review.syncStatus().lastError, null);
  await f.drain();
  assert.equal(f.review.syncStatus().pending, 0);
});

test('splitting a legacy 51-photo job preserves its unread tail and all operation links', async t => {
  const f = fixture(t);
  const ids = Array.from({ length: 51 }, (_, i) => uuid(i + 1));
  for (const id of ids) f.seed(id, id === ids.at(-1) ? main : partnerA, false);
  const { receipt } = f.review.applyDecision({ action: 'approve', assetIds: ids });
  const job = f.repo.nextSyncJob();
  await assert.rejects(f.review.pushDecisionToImmich({ ...job, assetIds: job.assetIds.slice(0, 50) }),
    { code: 'decision_sync_changed' });
  assert.deepEqual(f.repo.nextSyncJob().assetIds, [ids.at(-1)]);
  assert.equal(f.review.syncStatus().waiting, 50);
  await f.drain();
  const status = f.repo.decisions.status(receipt.operationId);
  assert.deepEqual([status.synced, status.waiting, status.pending], [1, 50, 0]);
  assert.deepEqual(f.calls.filter(c => c[0] === 'add').map(c => c[3]), [[ids.at(-1)]]);
});

test('a legacy Curate slice ignores a superseded, synced member even when it is now trashed or shared', async t => {
  for (const trashed of [true, false]) {
    const f = fixture(t);
    f.seed(one, main, false);
    f.seed(two, partnerA, false).isTrashed = trashed;
    f.review.applyDecision({ action: 'approve', assetIds: [one, two] });
    f.repo.setManualFrameTags({ assetIds: [two], action: 'reject',
      addTags: ['frame/never-show', 'frame/reviewed'], removeTags: ['frame/eligible'] });
    assert.equal(f.repo.decisions.pendingFor(two).length, 0);
    const add = f.remote.tagAssetsBulk;
    f.remote.tagAssetsBulk = async () => { throw new ImmichApiError('tag service unavailable', 404); };
    await assert.rejects(f.review.pushDecisionToImmich(f.repo.nextSyncJob()), { status: 404 });
    f.remote.tagAssetsBulk = add;
    await f.drain();
    assert.ok(!f.calls.some(c => c[0] === 'read' && c[1] === two));
    assert.ok(f.photos.get(one).tags.has('frame/eligible'));
    assert.equal(f.review.syncStatus().waiting, 0);
    assert.equal(f.review.syncStatus().dead, 0);
  }
});

test('Undo and a later decision while waiting publish only the current intent, and dismissal survives reopen and key changes', async t => {
  const f=fixture(t);
  f.seed(two,partnerA); f.seed(three,partnerA);
  await f.identify();
  const {receipt}=f.review.applyDecision({action:'approve',assetIds:[two]});
  const {operationId,targetOperationId}=receipt.undo;
  await f.review.applyUndo({kind:'undo',operationId,targetOperationId});
  f.review.applyDecision({action:'reject',assetIds:[two]});
  f.review.applyDecision({action:'approve',assetIds:[three]});
  const job=f.repo.db.prepare('SELECT MAX(id) id FROM pending_sync_jobs').get();
  assert.equal(f.repo.dismissDeadSyncJob(job.id),false);
  f.repo.deadLetterSyncJob(job.id,'failed');
  assert.equal(f.repo.dismissDeadSyncJob(job.id),true);
  f.remote.apiKey='second';
  await f.drain();
  assert.deepEqual([...f.photos.get(two).tags].sort(),['frame/never-show','frame/reviewed']);
  assert.equal(f.photos.get(three).tags.size,0);
  assert.equal(f.calls.filter(c=>c[0]==='add').length,1);
  const again = new Repository(f.repo.databasePath);
  try {
    again.initSchema();
    again.writers = new PhotoWriters(again, f.remote);
    await beginPhotoWrite(again,f.remote);
    assert.equal(again.nextSyncJob(),null);
    assert.equal(again.deadSyncJobCount(),0);
  } finally { again.close(); }
});

test('caption refusal is terminal only for the exact 400 and a second confirmed photo, never a 403 or a deletion', async t => {
  const f=fixture(t);
  f.remote.permissions=[];
  f.seed(one,partnerA); f.seed(two,partnerB); f.seed(three,partnerA);
  for(const id of [one,two,three]) f.queue(id);
  const item=assetId=>({assetId,caption:'Test'});
  await f.captions.pushOne(item(one));
  const row=f.repo.db.prepare('SELECT * FROM caption_writeback WHERE asset_id=?').get(one);
  assert.equal(row.status,'failed'); assert.equal(row.attempts,0); assert.match(row.last_error,/another Immich account/);
  f.remote.updateAsset=async()=>{throw new ImmichApiError('Forbidden',403);};
  await assert.rejects(f.captions.pushOne(item(two)),{status:403});
  f.remote.updateAsset=async()=>{f.photos.delete(three);throw refused();};
  await assert.rejects(f.captions.pushOne(item(three)),{status:400});
  assert.equal(f.captions.status().pending,2);
  f.remote.apiKey='second'; f.remote.permissions=['user.read'];
  await f.identify();
  assert.equal(f.captions.status().waiting,1);
  assert.equal(f.captions.status().failed,1);
});

test('an outage followed by an all-waiting caption queue clears the worker diagnostic', async t => {
  const f = fixture(t);
  f.seed(one, partnerA);
  f.queue(one);
  const { requestJson, getAsset } = f.remote;
  f.remote.requestJson = f.remote.getAsset = async () => { throw new ImmichApiError('offline', 503); };
  f.captions.start();
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.match(f.captions.status().lastError, /offline/);
    Object.assign(f.remote, { requestJson, getAsset });
    const later = Date.now() + 60_001;
    t.mock.method(Date, 'now', () => later);
    f.captions.wake();
    await new Promise(resolve => setImmediate(resolve));
    const { pending, failed, waiting, lastError } = f.captions.status();
    assert.deepEqual([pending, failed, waiting, lastError], [0, 0, 1, null]);
  } finally { await f.captions.stop(); }
});

async function route(t,f) {
  const config={voice:{},ambient:{immichMetadataWriteback:true,immichLocationMetadataKey:'location'}};
  const handler=createVoiceRoutes({immich:f.remote,review:f.review,config,requireImmich:()=>true});
  const server=createServer(async(req,res)=>{
    try { await handler(req,res,new URL(req.url,'http://local')); }
    catch { res.writeHead(500).end('{}'); }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  return async(id,action)=>{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/api/assets/${id}/${action}`,
      {method:action==='metadata'?'GET':'POST'});
    return [response.status,await response.json()];
  };
}

test('Frame saves other owners without writes, even when the photo has no local record', async t => {
  const f=fixture(t);
  f.seed(one,partnerA);
  f.photos.set(two,{...f.photos.get(one),id:two,ownerId:partnerB});
  const call=await route(t,f);
  for(const [id,action,message] of [
    [one,'never-show',"Saved in Pictaria. Frame can't hide this photo yet, because it belongs to another Immich account."],
    [two,'favorite',"Saved in Pictaria. It can't be marked in Immich, because the photo belongs to another Immich account."],
  ]){
    assert.deepEqual(await call(id,action),[502,{error:{code:'decision_sync_pending',message},savedLocally:true,sync:'pending'}]);
    assert.ok(f.repo.decisions.pendingFor(id).length);
  }
  assert.equal(f.repo.assetOwner(two),'');
  assert.deepEqual(f.calls.filter(Array.isArray),[['read',two]]);
  assert.equal(f.review.syncStatus().waiting,2);
  assert.equal(f.repo.db.prepare('SELECT SUM(attempts) n FROM pending_sync_jobs').get().n,0);
});

test('Frame trusts a positive count, reads once on a duplicate, and refuses silent omissions or a retained eligible tag', async t => {
  const f=fixture(t);
  const call=await route(t,f);
  f.remote.permissions=[];
  f.seed(one,main); f.seed(two,partnerA);
  await f.identify();
  f.calls.length=0;
  assert.equal((await call(one,'favorite'))[0],200);
  assert.deepEqual(f.calls,[['read',one],'list','list',['add','https://old.invalid','first',[one]],'list']);
  f.calls.length=0;
  assert.equal((await call(one,'favorite'))[0],200);
  assert.equal(f.calls.filter(c=>c[0]==='read').length,2);
  const [status,body]=await call(two,'favorite');
  assert.equal(status,502); assert.equal(body.error.code,'decision_sync_pending');
  f.photos.get(one).tags.add('frame/eligible'); f.photos.get(one).tags.add('frame/never-show');
  f.remote.untagAssets=async()=>{};
  assert.equal((await call(one,'never-show'))[0],502);
});

test('a settings change during tag changes cannot redirect the write or its verification', async t => {
  for (const kind of ['frame','curate','ai']) {
    const f=fixture(t);
    f.seed(one,main); f.queue(one);
    const list=f.remote.listTags;
    f.remote.listTags=async function(){
      f.remote.baseUrl='https://new.invalid'; f.remote.apiKey='second';
      return list.call(this);
    };
    if(kind==='frame') await f.review.frameDecision(one,'frame_hide');
    if(kind==='curate') {
      f.review.applyDecision({action:'approve',assetIds:[one]});
      await f.review.pushDecisionToImmich(f.repo.nextSyncJob());
    }
    if(kind==='ai') await f.ai.tick();
    const writes=f.calls.filter(c=>['add','remove'].includes(c[0]));
    assert.ok(writes.length>0);
    for(const [,address,key] of writes) assert.deepEqual([address,key],['https://old.invalid','first']);
  }
});

test('voice skips partner labels and suppresses only a confirmed ownership refusal with an unidentified key', async t => {
  const f=fixture(t);
  f.seed(one,partnerA).locationEnrichment={label:'Sample'};
  f.remote.getAssetMetadataByKey=async()=>null;
  let writes=0;
  f.remote.upsertAssetMetadata=async()=>{writes++;throw refused();};
  const warnings=[];
  t.mock.method(console,'warn',(...args)=>warnings.push(args));
  const call=await route(t,f);
  assert.equal((await call(one,'metadata'))[0],200);
  assert.equal(writes,0);
  f.remote.permissions=[]; f.repo.writers.reset();
  assert.equal((await call(one,'metadata'))[0],200);
  assert.equal(writes,1); assert.equal(warnings.length,0);
  f.remote.upsertAssetMetadata=async()=>{throw new ImmichApiError('Forbidden',403);};
  await call(one,'metadata'); assert.equal(warnings.length,1);
});

test('a previously unknown photo identified during verification waits without a repair or an attempt', async t => {
  for (const kind of ['ai','curate']) {
    const f = fixture(t);
    f.seed(two,partnerA,false);
    const read = f.remote.getAsset;
    let reads = 0;
    f.remote.getAsset = async function(id) {
      const photo = await read.call(this,id);
      if (++reads === 1) delete photo.ownerId;
      return photo;
    };
    if (kind === 'ai') {
      f.queue(two);
      await f.ai.tick();
      assert.equal(f.ai.status().waiting,1);
      assert.equal(f.repo.aiTagSync.retryAfter(),0);
      assert.equal(f.repo.db.prepare('SELECT attempts FROM ai_tag_sync').get().attempts,0);
    } else {
      f.review.applyDecision({action:'approve',assetIds:[two]});
      await f.drain();
      assert.equal(f.review.syncStatus().waiting,1);
      assert.equal(f.repo.db.prepare('SELECT attempts FROM pending_sync_jobs').get().attempts,0);
    }
    assert.equal(f.calls.filter(c => c[0] === 'add').length,1);
  }
});

test('Immich 3 keeps legacy queue selection and never receives an identity question', async t => {
  const f = fixture(t);
  const queries = [];
  f.remote.requestJson = async path => { queries.push(path); return {major:3,minor:4,patch:1}; };
  f.seed(two,partnerA);
  f.queue(two);
  await f.identify();
  assert.equal(f.ai.status().pending,1);
  assert.equal(f.captions.status().waiting,0);
  await assert.rejects(f.captions.pushOne(f.repo.captionWritebackNext()[0]),{status:400});
  f.calls.length = 0;
  await f.review.frameDecision(two, 'frame_hide');
  assert.equal(f.calls.filter(c => c[0] === 'read').length, 1, 'no new count verification on older Immich');
  assert.deepEqual(queries,['/server/version']);
});

test('malformed and refused tag replies are inconclusive and a new key can prove itself during an older probe', async t => {
  const f=fixture(t);
  f.seed(one,main);
  const ask=f.remote.requestJson;
  f.remote.permissions=tagPermissions;
  for(const response of [null,{},[{}],[{tagId:uuid(9),assetIds:[two]}],new ImmichApiError('refused',403)]) {
    f.repo.writers.reset();
    f.remote.requestJson=async function(path,opts) {
      if (path!=='/tags/assets/search') return ask.call(this,path,opts);
      if (response instanceof Error) throw response;
      return response;
    };
    await f.identify(); assert.equal(f.repo.mainUser,'');
  }
  const gate=Promise.withResolvers(), started=Promise.withResolvers();
  f.remote.permissions=['user.read'];
  f.repo.writers.reset();
  f.remote.requestJson=async function(path,opts) {
    if (path==='/users/me' && this.apiKey==='first') { started.resolve(); await gate.promise; }
    return ask.call(this,path,opts);
  };
  const earlier=f.identify();
  await started.promise;
  f.remote.apiKey='second';
  assert.equal((await f.identify()).user,partnerA);
  gate.resolve();
  assert.equal((await earlier).current(),false);
  assert.equal(f.repo.mainUser,partnerA);
});
