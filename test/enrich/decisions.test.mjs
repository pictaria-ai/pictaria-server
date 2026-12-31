import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from '../../src/enrich/repository.mjs';
import { MAX_STACK_MEMBERS, ReviewService } from '../../src/enrich/reviewService.mjs';
import { TagWriteCoordinator } from '../../src/enrich/tagWriteCoordinator.mjs';
import { RECEIPT_MS, TOMBSTONE_MS } from '../../src/enrich/decisions.mjs';
import { SYNC_ACTION_RULES } from '../../src/enrich/reviewActions.mjs';
import { loadV1Taxonomy } from '../enrich/helpers.mjs';

const id = n => `00000000-0000-0000-0000-${String(n).padStart(12,'0')}`;
const IDS = [id(1),id(2),id(3)];
class Remote {
  constructor() { this.tags=new Set(['frame/eligible','frame/reviewed','frame/favorite','frame/never-show']); this.assets=new Map(); this.calls=[]; }
  async listTags() { return [...this.tags].map(value=>({id:value,value})); }
  async upsertTags(values) { values.forEach(t=>this.tags.add(t)); return values.map(value=>({id:value,value})); }
  async getAsset(assetId) { return {id:assetId,tags:[...(this.assets.get(assetId)??[])].map(value=>({id:value,value}))}; }
  async tagAssetsBulk({assetIds,tagIds}) { this.calls.push(['add',assetIds,tagIds]); for(const id of assetIds) {const s=this.assets.get(id)??new Set();tagIds.forEach(t=>s.add(t));this.assets.set(id,s);} return {count:assetIds.length}; }
  async untagAssets({assetIds,tagId}) { this.calls.push(['remove',assetIds,[tagId]]); for(const id of assetIds)this.assets.get(id)?.delete(tagId); }
}
async function fixture(work) {
 const dir=mkdtempSync(join(tmpdir(),'pic368-')), path=join(dir,'enrichment.sqlite');
 let repo=new Repository(path); repo.initSchema();
 const immich=new Remote(), tagWrites=new TagWriteCoordinator();
 let review=new ReviewService({repo,immich,tagWrites,taxonomy:loadV1Taxonomy(),verifyDelayMs:0});
 const f={path,immich,tagWrites,get repo(){return repo;},get review(){return review;},
  seed(ids=IDS,offset=0) { ids.forEach((assetId,i)=>{repo.upsertAsset({id:assetId,fileCreatedAt:new Date(Date.UTC(2026,0,1)+offset+i*1000).toISOString()});repo.reviewListAdd([assetId],'test');}); },
  async drain(){for(let i=0;i<100;i++){const j=repo.nextSyncJob();if(!j)return;assert.equal(j.invalidReason,null);await review.pushDecisionToImmich({...j,assetIds:j.assetIds.slice(0,50)});repo.completeSyncJobSlice(j.id,Math.min(j.assetIds.length,50));}throw Error('queue did not drain');},
  async restart(){repo.close();repo=new Repository(path);repo.initSchema();review=new ReviewService({repo,immich,tagWrites,taxonomy:loadV1Taxonomy(),verifyDelayMs:0});},
  accept(action,assetId){const rule=SYNC_ACTION_RULES[action];return repo.recordDecision({assetIds:[assetId],addTags:rule.add,removeTags:rule.remove,action});}
 };
 try{await work(f);}finally{await review.stopSyncWorker();repo.close();rmSync(dir,{recursive:true,force:true});}
}
const undoPayload = receipt => {const {expiresAt,...payload}=receipt.undo;return payload;};
const local = (f,assetId)=>f.repo.loadAssetTagsFor([assetId])[assetId]??[];
async function waitFor(condition) {
 const deadline=Date.now()+5000;
 while(!condition()) { assert.ok(Date.now()<deadline,'worker did not reach expected state');await new Promise(r=>setTimeout(r,5)); }
}

test('old queued/dead approval uses current scoped intent, preserves custom tags, and never reapplies after completion',async()=>{
 await fixture(async f=>{f.seed();const old=f.accept('approve',IDS[0]);f.repo.deadLetterSyncJob(old,'test outage');await f.review.frameDecision(IDS[0],'frame_hide');await f.drain();
 f.immich.assets.get(IDS[0]).add('family/holiday');f.immich.assets.get(IDS[0]).delete('frame/never-show'); // later direct Immich edit
 const calls=f.immich.calls.length;f.repo.retryDeadSyncJobs(old);await f.drain();assert.equal(f.immich.calls.length,calls);assert.deepEqual([...f.immich.assets.get(IDS[0])],['family/holiday']);
 });
});
test('partial remote write survives restart and converges to a newer Hide without replaying old approval',async()=>{
 await fixture(async f=>{f.seed();const receipt=f.review.applyDecision({action:'selection',assetIds:IDS,keepers:[IDS[0]]}).receipt;const original=f.immich.tagAssetsBulk.bind(f.immich);let once=true;
 f.immich.tagAssetsBulk=async p=>{await original(p);if(once){once=false;throw Error('lost connection after remote mutation');}};
 const job=f.repo.nextSyncJob();await assert.rejects(f.review.pushDecisionToImmich(job),/lost connection/);assert.equal(f.repo.decisions.status(receipt.operationId).sync,'pending');
 await f.restart();f.accept('frame_hide',IDS[0]);await f.drain();assert.ok(f.immich.assets.get(IDS[0]).has('frame/never-show'));assert.equal(f.immich.assets.get(IDS[0]).has('frame/eligible'),false);
 assert.equal(f.repo.decisions.status(receipt.operationId).sync,'superseded');
 });
});
test('new intent accepted during an in-flight remote write remains pending until a follow-up repairs it',async()=>{
 await fixture(async f=>{f.seed();f.accept('approve',IDS[0]);const original=f.immich.tagAssetsBulk.bind(f.immich);let once=true;
 f.immich.tagAssetsBulk=async p=>{await original(p);if(once){once=false;f.accept('frame_hide',IDS[0]);}};
 const old=f.repo.nextSyncJob();await assert.rejects(f.review.pushDecisionToImmich(old),{code:'decision_sync_changed'});assert.ok(f.repo.decisions.pendingFor(IDS[0]).length>0);
 await f.drain();assert.ok(f.immich.assets.get(IDS[0]).has('frame/never-show'));assert.equal(f.immich.assets.get(IDS[0]).has('frame/eligible'),false);
 });
});
test('Frame Favorite/Hide on an unlisted photo retain narrow semantics and do not touch remote AI/custom tags',async()=>{
 await fixture(async f=>{const assetId=id(90);f.immich.assets.set(assetId,new Set(['ai/scene/beach','personal/trip']));
 const result=await f.review.frameDecision(assetId,'frame_favorite');assert.equal(result.tag.value,'frame/favorite');assert.deepEqual(local(f,assetId),['frame/favorite']);assert.equal(f.repo.reviewListMembership([assetId]).size,0);
 await f.review.frameDecision(assetId,'frame_hide');assert.deepEqual(local(f,assetId),['frame/favorite','frame/never-show']);assert.deepEqual([...f.immich.assets.get(assetId)].sort(),['ai/scene/beach','frame/favorite','frame/never-show','personal/trip']);
});
});
test('Frame replies after mutation while verification is blocked; the background worker still repairs and acknowledges',async()=>{
 for(const action of ['frame_favorite','frame_hide'])await fixture(async f=>{
  const assetId=id(90), rule=SYNC_ACTION_RULES[action];
  f.immich.assets.set(assetId,new Set(['frame/eligible']));
  const verify=f.review.verifyAndRepairTags.bind(f.review);
  let release, verifying=false, replied=false, result, failure;
  const gate=new Promise(resolve=>{release=resolve;});
  f.review.verifyAndRepairTags=async(...args)=>{verifying=true;await gate;return verify(...args);};
  // Immich accepts the write but initially drops it. The response must not
  // wait for the repair; success is still followed by real verification.
  const add=f.immich.tagAssetsBulk.bind(f.immich);let mutations=0;
  f.immich.tagAssetsBulk=async p=>{mutations++;if(mutations<=2)return {count:1};return add(p);};
  f.review.startSyncWorker();
  const request=f.review.frameDecision(assetId,action).then(r=>{result=r;replied=true;},e=>{failure=e;});
  try {
   await waitFor(()=>replied||failure);
   assert.equal(failure,undefined);assert.equal((result.tag??result.addedTag).value,rule.add[0]);
   await waitFor(()=>verifying);
   assert.equal(mutations,2,'one inline mutation and one worker attempt; no inline verification');
   assert.equal(f.repo.pendingSyncJobCount(),1);assert.ok(f.repo.decisions.pendingFor(assetId).length>0);
  } finally {release();await request;}
  await waitFor(()=>f.repo.pendingSyncJobCount()===0);
  assert.equal(f.repo.decisions.pendingFor(assetId).length,0);
  assert.ok(f.immich.assets.get(assetId).has(rule.add[0]));
  if(action==='frame_hide')assert.equal(f.immich.assets.get(assetId).has('frame/eligible'),false);
 });
});
test('failed inline Frame work wakes the worker after the attempt and remains recoverable',async()=>{
 await fixture(async f=>{
  const add=f.immich.tagAssetsBulk.bind(f.immich);let first=true;
  f.immich.tagAssetsBulk=async p=>{if(first){first=false;throw Error('temporary connection failure');}return add(p);};
  f.review.startSyncWorker();
  await assert.rejects(f.review.frameDecision(IDS[0],'frame_favorite'),e=>e.savedLocally===true);
  await waitFor(()=>f.repo.pendingSyncJobCount()===0);
  assert.ok(f.immich.assets.get(IDS[0]).has('frame/favorite'));assert.equal(f.repo.decisions.pendingFor(IDS[0]).length,0);
 });
});
test('failed synchronization reports failure and retries current work without new human revision or AI',async()=>{
 await fixture(async f=>{f.seed();const receipt=f.review.applyDecision({action:'selection',assetIds:IDS,keepers:[IDS[0]]}).receipt;const j=f.repo.nextSyncJob();f.repo.deadLetterSyncJob(j.id,'Permission denied');
 assert.equal(f.repo.decisions.status(receipt.operationId).sync,'failed');const human=f.repo.decisions.humanId(IDS[0]);
 f.repo.decisions.retry(receipt.operationId);assert.equal(f.repo.decisions.humanId(IDS[0]),human);await f.drain();assert.equal(f.repo.decisions.status(receipt.operationId).sync,'synced');
 });
});
test('deleted or trashed remote photos never produce a synced receipt; permanent errors park once',async()=>{
 await fixture(async f=>{f.seed();const receipt=f.review.applyDecision({action:'selection',assetIds:IDS,keepers:[IDS[0]]}).receipt;f.immich.getAsset=async()=>({isTrashed:true,tags:[]});f.review.startSyncWorker();
 for(let i=0;i<100&&f.repo.pendingSyncJobCount();i++)await new Promise(r=>setImmediate(r));await f.review.stopSyncWorker();
 assert.equal(f.repo.pendingSyncJobCount(),0);assert.equal(f.repo.deadSyncJobCount(),3);assert.equal(f.repo.decisions.status(receipt.operationId).sync,'failed');assert.equal(f.immich.calls.length,0);
});
});
test('consecutive Frame HTTP actions do not wait on the default 1500 ms worker settle',async t=>{
 await fixture(async f=>{
  const {createServer}=await import('node:http');const {createVoiceRoutes}=await import('../../src/routes/voice.mjs');
  const route=createVoiceRoutes({immich:f.immich,review:f.review,config:{voice:{},ambient:{}},requireImmich:()=>true});
  const server=createServer(async(req,res)=>{if(!await route(req,res,new URL(req.url,'http://local')))res.writeHead(404).end();});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}/api/assets/`;
  f.review.verifyDelayMs=1500;
  const verify=f.review.verifyAndRepairTags.bind(f.review);let settling=false;
  f.review.verifyAndRepairTags=(...args)=>{settling=true;return verify(...args);};
  f.review.startSyncWorker();const timings=[];
  try {
   for(let i=0;i<4;i++) {
    const started=performance.now();const response=await fetch(base+id(i+90)+(i%2?'/never-show':'/favorite'),{method:'POST'});
    assert.equal(response.status,200);await response.json();timings.push(performance.now()-started);
    assert.ok(timings.at(-1)<1000,`Frame action ${i+1} waited ${timings.at(-1)} ms`);
    if(i===0)await waitFor(()=>settling);
   }
   assert.ok(f.repo.pendingSyncJobCount()>0,'verification remains pending after the fast replies');
  } finally {
   f.review.verifyDelayMs=0;await f.review.stopSyncWorker();await new Promise(r=>server.close(r));
  }
  await f.drain();assert.equal(f.repo.pendingSyncJobCount(),0);
  t.diagnostic(`Consecutive Frame HTTP actions: ${timings.map(n=>n.toFixed(1)).join(', ')} ms`);
 });
});
test('overlapping Frame actions on one photo succeed without recording a sync failure', async t => {
  const { createVoiceRoutes } = await import('../../src/routes/voice.mjs');
  for (const [first, second, phase, pendingApproval] of [
    ['favorite', 'favorite', 'getAsset'],
    ['favorite', 'never-show', 'listTags'],
    ['never-show', 'favorite', 'untagAssets'],
    ['never-show', 'never-show', 'untagAssets'],
    ['favorite', 'never-show', 'getAsset', true],
  ]) await t.test(`${first} then ${second} during ${phase}`, async () => fixture(async f => {
    const assetId = IDS[0];
    f.seed([assetId]);
    if (pendingApproval) f.accept('approve', assetId);
    const events = [];
    const route = createVoiceRoutes({
      immich: f.immich, review: f.review, config: { voice: {}, ambient: {} }, requireImmich: () => true,
      activityLog: {
        assetFavorited: event => events.push({ action: 'favorite', ...event }),
        assetHidden: event => events.push({ action: 'never-show', ...event }),
      },
    });
    const post = async action => {
      const result = {};
      const response = {
        writeHead(status) { result.status = status; },
        end(body) { result.body = JSON.parse(body); },
      };
      await route({ method: 'POST' }, response, new URL('http://local/api/assets/' + assetId + '/' + action));
      return result;
    };
    // The second action saves locally while the first owns the tag writer.
    // Do not await the second writer inside the first one's Immich call.
    const original = f.immich[phase].bind(f.immich);
    let next;
    f.immich[phase] = (...args) => {
      next ??= post(second);
      return original(...args);
    };
    const one = await post(first);
    assert.ok(next);
    const two = await next;
    assert.deepEqual([one.status, two.status], [200, 200]);
    assert.deepEqual(events, [{ action: first, assetId }, { action: second, assetId }]);
    for (const [action, { body }] of [[first, one], [second, two]]) {
      assert.equal(body.assetId, assetId);
      assert.equal((body.tag ?? body.addedTag).value, 'frame/' + action);
    }
    assert.equal(f.repo.pendingSyncJobCount(), pendingApproval ? 3 : 2);
    assert.equal(f.repo.db.prepare('SELECT COUNT(*) n FROM pending_sync_jobs WHERE attempts OR last_error IS NOT NULL').get().n, 0);
    assert.equal(f.immich.calls.some(([kind,, tags]) => kind === 'add' && tags.includes('frame/eligible')), false);
    assert.equal(f.immich.calls.some(([kind,, tags]) => kind === 'remove' && tags.includes('frame/never-show')), false);
    const expected = new Set(['frame/' + first, 'frame/' + second]);
    assert.deepEqual(f.immich.assets.get(assetId), expected);
    await f.drain();
    assert.deepEqual(f.immich.assets.get(assetId), expected);
    assert.equal(f.repo.decisions.pendingFor(assetId).length, 0);
  }));
});

test('Frame still stops before mutation if the photo becomes unavailable during tag lookup', async () => {
  await fixture(async f => {
    const assetId = IDS[0];
    f.seed([assetId]);
    const list = f.immich.listTags.bind(f.immich);
    f.immich.listTags = async () => {
      f.repo.upsertAsset({ id: assetId, isOffline: true });
      return list();
    };
    await assert.rejects(f.review.frameDecision(assetId, 'frame_hide'), {
      code: 'decision_asset_unavailable', savedLocally: true,
    });
    assert.deepEqual(f.immich.calls, []);
    assert.equal(f.repo.nextSyncJob().attempts, 1);
    assert.throws(() => f.repo.decisions.assertAvailable([assetId]), unavailable);
  });
});

test('newer Frame Hide during settle, verification reads or repair settle prevents stale approval repair',async()=>{
 for(const phase of ['settle','read','repair-settle'])await fixture(async f=>{
  f.seed([IDS[0]]);const receipt=f.review.applyDecision({action:'approve',assetIds:[IDS[0]]}).receipt;
  let release, entered=false;
  const gate=new Promise(resolve=>{release=resolve;});
  const verify=f.review.verifyAndRepairTags.bind(f.review);
  let passes=0;
  f.review.verifyAndRepairTags=(job,options)=>verify(job,{...options,runExclusive:async work=>{
   passes++;
   if((phase==='settle'&&passes===1)||(phase==='repair-settle'&&passes===2)){entered=true;await gate;}
   return options.runExclusive(work);
  }});
  if(phase==='repair-settle') {
   const add=f.immich.tagAssetsBulk.bind(f.immich);let first=true;
   f.immich.tagAssetsBulk=async p=>{if(first){first=false;return;}return add(p);};
  }
  if(phase==='read') {
   const get=f.immich.getAsset.bind(f.immich);let reads=0;
   f.immich.getAsset=async assetId=>{
    if(++reads===2){f.immich.assets.get(assetId).delete('frame/eligible');entered=true;await gate;}
    return get(assetId);
   };
  }
  const recordFailure=f.repo.recordSyncJobFailure.bind(f.repo);let failures=0;
  f.repo.recordSyncJobFailure=(...args)=>{failures++;return recordFailure(...args);};
  f.review.startSyncWorker();let hide;
  try {
   await waitFor(()=>entered);const start=f.immich.calls.length;
   let replied=false;hide=f.review.frameDecision(IDS[0],'frame_hide').then(()=>{replied=true;});
   if(phase!=='read')await waitFor(()=>replied); // no write lock held during either settle
   release();await hide;await waitFor(()=>f.repo.pendingSyncJobCount()===0);
   assert.ok(f.immich.calls.slice(start).every(([kind,,tags])=>!(kind==='add'&&tags.includes('frame/eligible'))));
   assert.ok(f.immich.assets.get(IDS[0]).has('frame/never-show'));assert.equal(f.immich.assets.get(IDS[0]).has('frame/eligible'),false);
   assert.equal(failures,0);assert.equal(f.repo.deadSyncJobCount(),0);
   assert.equal(f.repo.decisions.status(receipt.operationId).sync,'superseded');
  } finally {release();await hide;}
 });
});
test('unavailable photos are isolated; healthy siblings sync, and ordinary failed-job retry recovers after restart',async()=>{
 for(const mode of ['trashed','offline','404','410','local','verification','bulk-race'])await fixture(async f=>{
  f.seed();const receipt=f.review.applyDecision({action:'reviewed',assetIds:IDS}).receipt;
  const human=IDS.map(assetId=>f.repo.decisions.humanId(assetId));
  const get=f.immich.getAsset.bind(f.immich), add=f.immich.tagAssetsBulk.bind(f.immich);
  let broken=true, readCount=0, writeStarted=false;
  if(mode==='local')f.repo.upsertAsset({id:IDS[1],isOffline:true});
  f.immich.getAsset=async assetId=>{
   if(assetId!==IDS[1])return get(assetId);
   if(mode==='local'){
    readCount++;
    return {...await get(assetId),isOffline:broken,isTrashed:false};
   }
   if(!broken)return get(assetId);
   if(mode==='verification'&&++readCount===1)return get(assetId);
   if(mode==='bulk-race'&&!writeStarted)return get(assetId);
   if(['404','410','bulk-race'].includes(mode))throw Object.assign(Error('Photo gone'),{status:Number(mode==='bulk-race'?404:mode)});
   return {...await get(assetId),[mode==='offline'?'isOffline':'isTrashed']:true};
  };
  if(mode==='bulk-race')f.immich.tagAssetsBulk=async p=>{
   await add(p);writeStarted=true;
   if(broken&&p.assetIds.includes(IDS[1]))throw Object.assign(Error('Photo vanished during mutation'),{status:404});
  };
  f.review.startSyncWorker();await waitFor(()=>f.repo.pendingSyncJobCount()===0);await f.review.stopSyncWorker();
  const [failed]=f.repo.deadSyncJobs();assert.equal(f.repo.deadSyncJobCount(),1,mode);assert.deepEqual(failed.assetIds,[IDS[1]]);
  assert.equal(failed.attempts,1);assert.equal(f.repo.decisions.status(receipt.operationId).sync,'failed');
  assert.equal(f.repo.decisions.status(receipt.operationId).synced,2);assert.equal(f.repo.decisions.status(receipt.operationId).pending,1);
  for(const assetId of [IDS[0],IDS[2]])assert.ok(f.immich.assets.get(assetId).has('frame/reviewed'));
  assert.deepEqual(IDS.map(assetId=>f.repo.decisions.humanId(assetId)),human);
  await f.restart();assert.equal(f.repo.decisions.status(receipt.operationId).synced,2);
  // Retry once while still unavailable: healthy photos are not rewritten.
  const calls=f.immich.calls.length;
  f.review.retryDeadSyncJobs(failed.id);f.review.startSyncWorker();await waitFor(()=>f.repo.pendingSyncJobCount()===0);await f.review.stopSyncWorker();
  assert.equal(f.immich.calls.length,calls);assert.equal(f.repo.deadSyncJobCount(),1);
  broken=false;
  f.repo.decisions.retry(receipt.operationId);await f.drain();
  if(mode==='local'){
   assert.equal(readCount,4,'two refusals, then the usual sync read and verification');
   f.repo.decisions.assertAvailable([IDS[1]]);
  }
  assert.equal(f.repo.decisions.status(receipt.operationId).sync,'synced');assert.equal(f.repo.deadSyncJobCount(),0);
  assert.deepEqual(IDS.map(assetId=>f.repo.decisions.humanId(assetId)),human);
 });
});
test('isolating unavailable jobs is atomic, preserves operation links and does not consume backlog capacity',async()=>{
 await fixture(async f=>{
  f.seed();const receipt=f.review.applyDecision({action:'reviewed',assetIds:IDS}).receipt;
  const job=f.repo.nextSyncJob();
  f.repo.db.exec("CREATE TRIGGER fail_split BEFORE INSERT ON decision_sync_links BEGIN SELECT RAISE(ABORT,'split fault'); END;");
  assert.throws(()=>f.repo.deadLetterSyncJobAssets(job.id,[IDS[1]],'unavailable'),/split fault/);
  assert.deepEqual(f.repo.nextSyncJob().assetIds,IDS);assert.equal(f.repo.deadSyncJobCount(),0);
  assert.equal(f.repo.decisions.status(receipt.operationId).pending,3);f.repo.db.exec('DROP TRIGGER fail_split');
  const padding=Array.from({length:1000},(_,i)=>id(i+100));
  for(let i=0;i<10;i++)f.repo.enqueueDecisionSync({assetIds:i===9?padding.slice(3):padding,action:'approve',addTags:['frame/eligible'],removeTags:[]});
  const refs=()=>f.repo.db.prepare('SELECT SUM(json_array_length(asset_ids_json)) n FROM pending_sync_jobs').get().n;
  assert.equal(refs(),10000);f.repo.deadLetterSyncJobAssets(job.id,[IDS[1]],'unavailable');assert.equal(refs(),10000);
  assert.deepEqual(f.repo.nextSyncJob().assetIds,[IDS[0],IDS[2]]);assert.equal(f.repo.decisions.status(receipt.operationId).pending,3);
  assert.equal(f.repo.decisions.status(receipt.operationId).sync,'failed');
 });
});
test('shared tag-service 404 and permission failures do not classify healthy photos as unavailable',async()=>{
 for(const status of [403,404])await fixture(async f=>{
  f.seed();f.review.applyDecision({action:'reviewed',assetIds:IDS});
  const list=f.immich.listTags.bind(f.immich);f.immich.listTags=async()=>{throw Object.assign(Error('tag service failure'),{status});};
  f.review.startSyncWorker();await waitFor(()=>f.repo.nextSyncJob()?.attempts===1);await f.review.stopSyncWorker();
  assert.equal(f.repo.deadSyncJobCount(),0);assert.deepEqual(f.repo.nextSyncJob().assetIds,IDS);
  f.immich.listTags=list;await f.drain();assert.equal(f.repo.pendingSyncJobCount(),0);
 });
});
test('retention pins pending work, then keeps receipts and tombstones for successive 30-day windows',async()=>{
 await fixture(async f=>{f.seed();
 const first=f.review.applyDecision({action:'selection',assetIds:IDS,keepers:[IDS[0]]}).receipt;
 const input=undoPayload(first);const receipt=f.repo.decisions.applyUndo(input);const now=Date.now();
 f.repo.decisions.prune(now+100*RECEIPT_MS);assert.deepEqual(f.repo.decisions.applyUndo(input),receipt);
 await f.drain();f.repo.decisions.prune(now);f.repo.decisions.prune(now+RECEIPT_MS-1);assert.deepEqual(f.repo.decisions.applyUndo(input),receipt);
 f.repo.decisions.prune(now+RECEIPT_MS);assert.throws(()=>f.repo.decisions.applyUndo(input),/expired/);
 f.repo.decisions.prune(now+RECEIPT_MS+TOMBSTONE_MS);
 assert.equal(f.repo.db.prepare('SELECT id FROM decision_operations WHERE id=?').get(receipt.operationId),undefined);
 assert.throws(()=>f.repo.decisions.applyUndo(input),/expired/);
 });
});
test('schema-13 pending/dead jobs adopt local latest intent once; upgrade and restart do not alter decisions',async()=>{
 await fixture(async f=>{f.seed();f.repo.recordDecision({assetIds:[IDS[0]],action:'approve',...{addTags:['frame/eligible'],removeTags:[]}});f.accept('frame_hide',IDS[0]);
 const old=f.repo.nextSyncJob();f.repo.deadLetterSyncJob(old.id,'old failure');
 f.repo.db.exec('DELETE FROM decision_intents; DELETE FROM decision_meta; PRAGMA user_version=13');const tags=local(f,IDS[0]);
 await f.restart();assert.equal(f.repo.db.prepare('PRAGMA user_version').get().user_version,24);assert.deepEqual(local(f,IDS[0]),tags);assert.equal(f.repo.deadSyncJobCount(),1);
 f.repo.retryDeadSyncJobs(old.id);await f.drain();assert.ok(f.immich.assets.get(IDS[0]).has('frame/never-show'));assert.equal(f.immich.assets.get(IDS[0]).has('frame/eligible'),false);
 });
});

test('Frame routes use the shared writer, retain response fields and report saved-but-pending failures',async()=>{
 await fixture(async f=>{
  const {createServer}=await import('node:http');const {createVoiceRoutes}=await import('../../src/routes/voice.mjs');
  const route=createVoiceRoutes({immich:f.immich,review:f.review,config:{voice:{},ambient:{}},requireImmich:()=>true});
  const server=createServer(async(req,res)=>{try{if(!await route(req,res,new URL(req.url,'http://local')))res.writeHead(404).end();}catch(e){res.writeHead(500).end(e.message);}});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}/api/assets/`;
  try{
   let response=await fetch(base+id(90)+'/favorite',{method:'POST'});assert.equal(response.status,200);assert.equal((await response.json()).tag.value,'frame/favorite');
   response=await fetch(base+id(90)+'/never-show',{method:'POST'});assert.equal(response.status,200);const body=await response.json();assert.equal(body.addedTag.value,'frame/never-show');assert.equal(body.removedTag.value,'frame/eligible');
   await f.drain();f.immich.tagAssetsBulk=async()=>{throw Error('PRIVATE credential from remote');};
   response=await fetch(base+id(91)+'/favorite',{method:'POST'});assert.equal(response.status,502);const fail=await response.json();assert.equal(fail.savedLocally,true);assert.equal(fail.sync,'pending');assert.doesNotMatch(JSON.stringify(fail),/PRIVATE/);assert.equal(f.repo.pendingSyncJobCount(),1);
   assert.equal((await fetch(base+'bad-id/favorite',{method:'POST'})).status,400);
  }finally{await new Promise(r=>server.close(r));}
 });
});

test('legacy migration skips malformed maximum SQLite IDs without looping or losing later restart',async()=>{
 await fixture(async f=>{f.repo.db.exec(`DELETE FROM decision_meta; INSERT INTO pending_sync_jobs(id,action,asset_ids_json,add_tags_json,remove_tags_json,created_at) VALUES(9223372036854775807,'approve','[]','[]','[]','now')`);
 await f.restart();assert.equal(f.repo.pendingSyncJobCount(),1);assert.match(f.repo.nextSyncJob().invalidReason,/row identifier/);
 });
});

test('legacy Keep best is atomic and its existing Undo is conditional across Frame actions',async()=>{
 await fixture(async f=>{f.seed();const result=f.review.applyDecision({action:'selection',assetIds:IDS,keepers:[IDS[0]]});
 assert.equal(result.receipt.assetCount,3);assert.deepEqual(local(f,IDS[0]),['frame/eligible']);assert.deepEqual(local(f,IDS[1]),['frame/reviewed']);
 f.accept('frame_favorite',IDS[1]);assert.throws(()=>f.repo.decisions.applyUndo(undoPayload(result.receipt)),/newer human/);
 assert.deepEqual(local(f,IDS[2]),['frame/reviewed']);
 });
 await fixture(async f=>{f.seed();f.repo.db.exec("CREATE TRIGGER fail_remainder BEFORE INSERT ON asset_tags WHEN NEW.tag='frame/reviewed' BEGIN SELECT RAISE(ABORT,'remainder fault'); END;");
 assert.throws(()=>f.review.applyDecision({action:'selection',assetIds:IDS,keepers:[IDS[0]]}),/remainder fault/);IDS.forEach(x=>assert.deepEqual(local(f,x),[]));assert.equal(f.repo.pendingSyncJobCount(),0);
 });
});
test('legacy selection rejects stale decided members instead of silently clearing a favorite',async()=>{
 await fixture(async f=>{f.seed();f.accept('frame_favorite',IDS[2]);assert.throws(()=>f.review.applyDecision({action:'selection',assetIds:IDS,keepers:[IDS[0]]}),/already been decided/);assert.deepEqual(local(f,IDS[0]),[]);});
});
test('hundreds of accepted decisions issue indexed Undo IDs',async()=>{
 await fixture(async f=>{const ids=Array.from({length:250},(_,i)=>id(i+1));f.seed(ids);let last;
 for(const assetId of ids)last=f.review.applyDecision({action:'approve',assetIds:[assetId]});
 const plan=f.repo.db.prepare("EXPLAIN QUERY PLAN SELECT receipt_json FROM decision_operations WHERE json_extract(receipt_json,'$.undo.operationId')=?").all(last.receipt.undo.operationId);
 assert.ok(plan.some(row=>row.detail.includes('idx_decision_undo_id')));
 });
});

test('a Frame action settling older human work does not drop the older Curate AI-tag synchronization',async()=>{
 await fixture(async f=>{f.seed();f.repo.recordProcessingRun({assetId:IDS[0],provider:'test',model:'test',promptVersion:'v1',taxonomyVersion:'v1',status:'succeeded',normalizedOutput:{}});
 f.repo.db.prepare("INSERT INTO asset_tags(asset_id,tag,source,created_at) VALUES(?,'ai/scene/landscape','ai','now')").run(IDS[0]);
 f.accept('approve',IDS[0]);await f.review.frameDecision(IDS[0],'frame_hide');
 await f.review.pushDecisionToImmich({assetIds:[IDS[0]],action:'frame_hide'});
 assert.equal(f.repo.decisions.pendingFor(IDS[0]).length,0);assert.equal(f.immich.assets.get(IDS[0]).has('ai/scene/landscape'),false);
 await f.drain();assert.ok(f.immich.assets.get(IDS[0]).has('ai/scene/landscape'));assert.ok(f.immich.assets.get(IDS[0]).has('frame/never-show'));assert.equal(f.immich.assets.get(IDS[0]).has('frame/eligible'),false);
 });
});

test('remaining AI-tag work keeps operation sync/status/retry/retention honest after human intent is superseded',async()=>{
 await fixture(async f=>{f.seed();f.repo.recordProcessingRun({assetId:IDS[0],provider:'test',model:'test',promptVersion:'v1',taxonomyVersion:'v1',status:'succeeded',normalizedOutput:{}});
 f.repo.db.prepare("INSERT INTO asset_tags(asset_id,tag,source,created_at) VALUES(?,'ai/scene/landscape','ai','now')").run(IDS[0]);
 const receipt=f.review.applyDecision({action:'approve',assetIds:[IDS[0]]}).receipt;
 await f.review.frameDecision(IDS[0],'frame_hide');
 await f.review.pushDecisionToImmich({assetIds:[IDS[0]],action:'frame_hide'});
 assert.equal(f.repo.decisions.pendingFor(IDS[0]).length,0);assert.equal(f.repo.decisions.status(receipt.operationId).sync,'pending');
 const original=f.immich.tagAssetsBulk.bind(f.immich);f.immich.tagAssetsBulk=async()=>{throw Error('tag permission failure');};
 const job=f.repo.nextSyncJob();await assert.rejects(f.review.pushDecisionToImmich(job));f.repo.deadLetterSyncJob(job.id,'tag permission failure');
 assert.equal(f.repo.decisions.status(receipt.operationId).sync,'failed');f.repo.decisions.prune(Date.now()+100*RECEIPT_MS);assert.equal(f.repo.decisions.status(receipt.operationId).sync,'failed');
 f.immich.tagAssetsBulk=original;assert.ok(f.repo.decisions.retry(receipt.operationId).retried>0);await f.drain();assert.equal(f.repo.decisions.status(receipt.operationId).sync,'superseded');
 });
});

test('Keep best has one receipt and two jobs, and only its exact Undo replays across a restart', async () => {
  const { createServer } = await import('node:http');
  const { createEnrichRoutes } = await import('../../src/routes/enrich.mjs');
  await fixture(async f => {
    f.seed();
    const server = createServer(async (req, res) => {
      const route = createEnrichRoutes({ repo: f.repo, review: f.review, config: {}, immich: f.immich });
      if (!await route(req, res, new URL(req.url, 'http://local'))) res.writeHead(404).end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/api/review/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const undo = body => post('curate/operations/apply', body);
    const count = table => f.repo.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n;
    try {
      const response = await post('decision', { action: 'selection', asset_ids: IDS, keepers: IDS.slice(0, 2) });
      assert.equal(response.status, 200);
      const { receipt } = await response.json();
      assert.equal(receipt.assetCount, 3);
      assert.equal(count('decision_operations'), 1);
      assert.equal(count('decision_sync_links'), 2);
      assert.equal(count('pending_sync_jobs'), 2);
      const payload = undoPayload(receipt);
      f.repo.upsertAsset({ id: IDS[2], isOffline: true });
      const reads = [];
      f.immich.getAsset = async id => { reads.push(id); return back(id); };
      await f.restart();
      assert.equal((await undo({ ...payload, kind: 'decision', mode: 'manual' })).status, 400);
      assert.equal((await undo({ ...payload, outcomes: {} })).status, 400);
      assert.equal((await undo({ ...payload, targetOperationId: 'wrong' })).status, 409);
      assert.deepEqual(reads, [], 'invalid Undo never triggers a read');
      const restored = await undo(payload);
      assert.equal(restored.status, 200);
      assert.deepEqual(reads, [IDS[2]]);
      const result = await restored.json();
      assert.equal(result.undo, null);
      IDS.forEach(id => assert.deepEqual(local(f, id), []));
      const jobs = count('pending_sync_jobs');
      await f.restart();
      assert.deepEqual(await (await undo(payload)).json(), result);
      assert.equal(count('pending_sync_jobs'), jobs);
      assert.equal(count('decision_operations'), 2);
      assert.equal((await undo({ ...payload, targetOperationId: 'changed' })).status, 409);
    } finally { await new Promise(resolve => server.close(resolve)); }
  });
});

test('Undo preserves later AI tags and its receipt replays after expiry and a newer Frame Hide', async () => {
  await fixture(async f => {
    f.seed();
    const { receipt } = f.review.applyDecision({ action: 'selection', assetIds: IDS, keepers: [IDS[0]] });
    const payload = undoPayload(receipt);
    f.repo.db.prepare("INSERT INTO asset_tags(asset_id,tag,source,created_at) VALUES(?,'ai/scene/new','ai','now')").run(IDS[0]);
    const restored = f.repo.decisions.applyUndo(payload);
    assert.deepEqual(local(f, IDS[0]), ['ai/scene/new']);

    await f.review.frameDecision(IDS[1], 'frame_hide');
    await f.restart();
    const jobs = f.repo.pendingSyncJobCount();
    assert.deepEqual(f.repo.decisions.applyUndo(payload, receipt.undo.expiresAt + 1), restored);
    assert.equal(f.repo.pendingSyncJobCount(), jobs);
    assert.deepEqual(local(f, IDS[0]), ['ai/scene/new']);
    assert.deepEqual(local(f, IDS[1]), ['frame/never-show']);
    await f.drain();
    assert.deepEqual([...f.immich.assets.get(IDS[1])], ['frame/never-show']);
  });
});

test('unredeemed Undo expires at 30 minutes and later human edits veto the whole selection', async () => {
  for (const later of ['expired', 'frame_favorite', 'frame_hide']) await fixture(async f => {
    f.seed();
    const { receipt } = f.review.applyDecision({ action: 'selection', assetIds: IDS, keepers: [IDS[0]] });
    if (later !== 'expired') await f.review.frameDecision(IDS[1], later);
    const before = IDS.map(id => local(f, id));
    const payload = undoPayload(receipt);
    assert.throws(() => f.repo.decisions.applyUndo(payload, later === 'expired' ? receipt.undo.expiresAt : Date.now()),
      later === 'expired' ? /expired/ : /newer human/);
    assert.deepEqual(IDS.map(id => local(f, id)), before);
  });
});

test('availability is review-scoped, atomic and independent of partial visual descriptors', async () => {
  await fixture(async f => {
    const id = IDS[0];
    f.repo.upsertAsset({ id, isOffline: true, thumbhash: 'thumb', duplicateId: 'duplicate' });
    assert.equal(f.repo.db.prepare('SELECT count(*) n FROM decision_availability').get().n, 0);
    f.seed();
    const available = () => f.repo.decisions.assertAvailable([id]);
    available();
    f.repo.upsertAsset({ id, isOffline: true });
    f.repo.upsertAsset({ id, isTrashed: true, isOffline: null });
    await f.restart();
    assert.throws(available, { code: 'curate_unavailable' });
    f.repo.upsertAsset({ id, isTrashed: false });
    assert.throws(available, { code: 'curate_unavailable' });
    f.repo.upsertAsset({ id, isOffline: false });
    available();
    const descriptors = () => ({ ...f.repo.db.prepare('SELECT thumbhash,duplicate_id FROM assets WHERE asset_id=?').get(id) });
    assert.deepEqual(descriptors(), { thumbhash: 'thumb', duplicate_id: 'duplicate' });
    f.repo.upsertAsset({ id, thumbhash: null, duplicateId: null, isTrashed: true });
    assert.deepEqual(descriptors(), { thumbhash: null, duplicate_id: null });
    assert.throws(() => f.review.applyDecision({ action: 'approve', assetIds: IDS }), { code: 'curate_unavailable' });
    assert.equal(f.repo.pendingSyncJobCount(), 0);
    f.repo.db.prepare('DELETE FROM review_list WHERE asset_id=?').run(id);
    assert.equal(f.repo.db.prepare('SELECT count(*) n FROM decision_availability').get().n, 0);
  });
});

const back = id => ({ id, isTrashed: false, isOffline: false, tags: [] });
const unavailable = { code: 'curate_unavailable', status: 409 };
const selection = { action: 'selection', assetIds: IDS, keepers: [IDS[0]] };

test('Approve, Keep best and Undo stay local unless a flag would block them', async () => {
  await fixture(async f => {
    f.seed();
    const reads = [];
    f.immich.getAsset = async id => { reads.push(id); return back(id); };
    const first = await f.review.applyUserDecision(selection);
    await f.review.applyUndo(undoPayload(first.receipt));
    assert.deepEqual(reads, []);
    f.repo.upsertAsset({ id: IDS[1], isOffline: true });
    f.repo.upsertAsset({ id: IDS[2], isTrashed: true });
    const { receipt } = await f.review.applyUserDecision(selection);
    assert.deepEqual(reads, IDS.slice(1));
    assert.equal(receipt.assetCount, 3);
    f.repo.decisions.assertAvailable(IDS);
    const payload = undoPayload(receipt);
    f.repo.upsertAsset({ id: IDS[0], isTrashed: true });
    await f.restart();
    const restored = await f.review.applyUndo(payload);
    assert.deepEqual(reads, [...IDS.slice(1), IDS[0]]);
    IDS.forEach(id => assert.deepEqual(local(f, id), []));
    f.repo.upsertAsset({ id: IDS[0], isOffline: true });
    await f.restart();
    assert.deepEqual(await f.review.applyUndo(payload), restored);
    assert.equal(reads.length, 3, 'replay ignores newer flags');
    assert.throws(() => f.repo.decisions.assertAvailable(IDS), unavailable);
    const approve = { action: 'approve', assetIds: [IDS[0]] };
    await f.review.applyUserDecision(approve);
    await f.review.applyUserDecision(approve);
    assert.equal(reads.length, 4, 'only the first approval needs a check');
    assert.deepEqual(local(f, IDS[0]), ['frame/eligible']);
  });
});

test('only explicit false for both flags on the requested photo permits a retry', async () => {
  await fixture(async f => {
    f.seed();
    const id = IDS[0];
    f.repo.upsertAsset({ id, isTrashed: true });
    f.repo.upsertAsset({ id: IDS[1], isOffline: true });
    for (const answer of [
      { ...back(IDS[1]), isTrashed: true }, { ...back(IDS[1]), isOffline: true },
      { id: IDS[1], isTrashed: false }, { id: IDS[1], isOffline: false },
      { ...back(IDS[1]), isTrashed: 0 }, { ...back(IDS[1]), isOffline: null },
      back(IDS[2]), null, Object.assign(new Error('gone'), { status: 404 }), new Error('timeout'),
    ]) {
      const reads = [];
      f.immich.getAsset = async (photo, { signal }) => {
        reads.push(photo);
        assert.ok(signal instanceof AbortSignal);
        if (photo === id) return back(id);
        if (answer instanceof Error) throw answer;
        return answer;
      };
      await assert.rejects(f.review.applyUserDecision(selection), unavailable);
      assert.deepEqual(reads, IDS.slice(0, 2));
      assert.equal(f.repo.decisions.unavailableMembers(IDS).length, 2);
      IDS.forEach(photo => assert.deepEqual(local(f, photo), []));
      assert.equal(f.repo.pendingSyncJobCount(), 0);
    }
  });
});

test('missing members, invalid selections and over-limit requests never start an availability read', async () => {
  await fixture(async f => {
    const ids = Array.from({ length: MAX_STACK_MEMBERS + 1 }, (_, i) => id(i + 1));
    f.seed(ids);
    const reads = [];
    f.immich.getAsset = async id => { reads.push(id); return back(id); };
    f.repo.upsertAsset({ id: IDS[0], isOffline: true });
    f.repo.markAssetsMissing([IDS[2]]);
    await assert.rejects(f.review.applyUserDecision(selection), unavailable);
    await assert.rejects(f.review.frameDecision(IDS[2], 'frame_favorite'), unavailable);
    await assert.rejects(f.review.applyUserDecision({ ...selection, keepers: [id(100)] }), /Keeper IDs/);
    for (const id of ids) f.repo.upsertAsset({ id, isOffline: true });
    await assert.rejects(f.review.applyUserDecision({ action: 'approve', assetIds: ids }), unavailable);
    assert.deepEqual(reads, []);
    assert.equal(f.repo.decisions.unavailableMembers(ids).length, ids.length);
    await f.review.applyUserDecision({ action: 'approve', assetIds: ids.slice(1) });
    assert.deepEqual(reads, ids.slice(1));
  });
});

test('over-limit Undo stays atomic and can be retried after an ordinary refresh reduces the flag count', async () => {
  await fixture(async f => {
    const ids = Array.from({ length: MAX_STACK_MEMBERS + 1 }, (_, i) => id(i + 1));
    f.seed(ids);
    const { receipt } = await f.review.applyUserDecision({ action: 'approve', assetIds: ids });
    for (const id of ids) f.repo.upsertAsset({ id, isOffline: true });
    const reads = [];
    f.immich.getAsset = async id => { reads.push(id); return back(id); };
    const payload = undoPayload(receipt);
    await assert.rejects(f.review.applyUndo(payload), unavailable);
    assert.deepEqual(reads, []);
    assert.equal(f.repo.decisions.unavailableMembers(ids).length, ids.length);
    ids.forEach(id => assert.deepEqual(local(f, id), ['frame/eligible']));
    f.repo.upsertAsset({ id: ids[0], isOffline: false });
    await f.review.applyUndo(payload);
    assert.deepEqual(reads, ids.slice(1));
    ids.forEach(id => assert.deepEqual(local(f, id), []));
  });
});

test('a single five-second deadline covers all flagged members and a late reply cannot save the Stack', async t => {
  await fixture(async f => {
    f.seed();
    for (const id of IDS) f.repo.upsertAsset({ id, isOffline: true });
    const controller = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => controller.signal);
    const reads = [];
    f.immich.getAsset = async (id, { signal }) => {
      reads.push([id, signal]);
      if (id === IDS[1]) controller.abort();
      return back(id);
    };
    await assert.rejects(f.review.applyUserDecision(selection), unavailable);
    assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[5000]]);
    assert.deepEqual(reads, IDS.slice(0, 2).map(id => [id, controller.signal]));
    assert.equal(f.repo.pendingSyncJobCount(), 0);
    assert.equal(f.repo.decisions.unavailableMembers(IDS).length, 3);
  });
});

test('Keep best retries once, revalidating the full selection and preserving newer observations', async () => {
  for (const change of ['missing', 'removed', 'new-flag', 'changed-flag', 'decision', 'connection']) {
    await fixture(async f => {
      f.seed();
      f.repo.upsertAsset({ id: IDS[0], isTrashed: true });
      let reads = 0;
      f.immich.getAsset = async id => {
        reads++;
        if (change === 'missing') f.repo.markAssetsMissing([IDS[1]]);
        if (change === 'removed') f.repo.db.prepare('DELETE FROM review_list WHERE asset_id=?').run(IDS[1]);
        if (change === 'new-flag') f.repo.upsertAsset({ id: IDS[1], isTrashed: true });
        if (change === 'changed-flag') f.repo.upsertAsset({ id, isOffline: true });
        if (change === 'decision') f.accept('frame_hide', IDS[1]);
        if (change === 'connection') f.immich.baseUrl = 'https://changed.invalid';
        return back(id);
      };
      await assert.rejects(f.review.applyUserDecision(selection), { status: 409 });
      assert.equal(reads, 1, change);
      assert.throws(() => f.repo.decisions.assertAvailable([IDS[0]]), unavailable);
      assert.deepEqual(local(f, IDS[0]), []);
      assert.deepEqual(local(f, IDS[1]), change === 'decision' ? ['frame/never-show'] : []);
      assert.deepEqual(local(f, IDS[2]), []);
    });
  }
});

test('Undo rechecks its expiry and every member after a flagged photo returns', async () => {
  for (const change of ['expiry', 'decision']) await fixture(async f => {
    f.seed();
    const { receipt } = f.review.applyDecision(selection);
    const undo = () => f.review.applyUndo(undoPayload(receipt));
    f.repo.upsertAsset({ id: IDS[0], isOffline: true });
    f.immich.getAsset = async id => ({ ...back(id), isOffline: true });
    await assert.rejects(undo(), unavailable);
    f.immich.getAsset = async id => {
      if (change === 'expiry') {
        f.repo.db.prepare("UPDATE decision_operations SET receipt_json=json_set(receipt_json,'$.undo.expiresAt',0) WHERE id=?")
          .run(receipt.operationId);
      } else f.accept('frame_favorite', IDS[1]);
      return back(id);
    };
    await assert.rejects(undo(), change === 'expiry' ? /expired/ : /newer human/);
    assert.deepEqual(local(f, IDS[0]), ['frame/eligible']);
    assert.throws(() => f.repo.decisions.assertAvailable([IDS[0]]), unavailable);
  });
});

test('Frame Favorite and Never show refuse uncertain flags before recording intent and recover on demand', async () => {
  for (const action of ['frame_favorite', 'frame_hide']) await fixture(async f => {
    f.seed();
    const id = IDS[0];
    const reads = [];
    let answer = { ...back(id), isTrashed: true };
    f.immich.getAsset = async photo => { reads.push(photo); return answer; };
    f.repo.upsertAsset({ id, isTrashed: true });
    await assert.rejects(f.review.frameDecision(id, action), unavailable);
    assert.equal(f.repo.pendingSyncJobCount(), 0);
    assert.deepEqual(local(f, id), []);
    assert.equal(f.immich.calls.length, 0);
    assert.throws(() => f.repo.decisions.assertAvailable([id]), unavailable);
    answer = back(id);
    await f.review.frameDecision(id, action);
    assert.deepEqual(reads, [id, id, id], 'one refusal, one recheck and the ordinary mutation read');
    f.repo.decisions.assertAvailable([id]);
    assert.deepEqual(local(f, id), SYNC_ACTION_RULES[action].add);
    await f.review.frameDecision(id, action);
    assert.equal(reads.length, 4, 'no extra read after recovery');
  });
});

test('a later human decision wins while Frame is checking an offline photo', async () => {
  await fixture(async f => {
    f.seed();
    const id = IDS[0];
    f.repo.upsertAsset({ id, isOffline: true });
    f.immich.getAsset = async photo => {
      f.accept('frame_hide', photo);
      return back(photo);
    };
    await assert.rejects(f.review.frameDecision(id, 'frame_favorite'), { code: 'curate_conflict' });
    assert.deepEqual(local(f, id), ['frame/never-show']);
    assert.equal(f.repo.pendingSyncJobCount(), 1);
    assert.equal(f.immich.calls.length, 0);
  });
});

test('a flagged sync retry fails closed on errors and incomplete replies, without an extra read', async () => {
  await fixture(async f => {
    f.seed();
    const id = IDS[0];
    f.review.applyDecision({ action: 'approve', assetIds: [id] });
    const job = f.repo.nextSyncJob();
    f.repo.upsertAsset({ id, isOffline: true });
    for (const response of [null, { id, isOffline: false }, new Error('timeout')]) {
      let reads = 0;
      f.immich.getAsset = async () => {
        reads++;
        if (response instanceof Error) throw response;
        return response;
      };
      await assert.rejects(f.review.pushDecisionToImmich(job), { code: 'decision_asset_unavailable' });
      assert.equal(reads, 1);
      assert.equal(f.immich.calls.length, 0);
      assert.throws(() => f.repo.decisions.assertAvailable([id]), unavailable);
    }
  });
});

test('a sync retry checks earlier members again before writing the batch', async () => {
  await fixture(async f => {
    f.seed();
    f.review.applyDecision({ action: 'approve', assetIds: IDS });
    f.repo.upsertAsset({ id: IDS[0], isOffline: true });
    f.immich.getAsset = async id => {
      if (id === IDS[1]) f.repo.upsertAsset({ id: IDS[0], isTrashed: true });
      return back(id);
    };
    await assert.rejects(f.review.pushDecisionToImmich(f.repo.nextSyncJob()),
      { code: 'decision_asset_unavailable', assetIds: [IDS[0]] });
    assert.equal(f.immich.calls.length, 0);
    assert.throws(() => f.repo.decisions.assertAvailable([IDS[0]]), unavailable);
  });
});

test('a failed availability observation rolls back the asset update', async () => {
  await fixture(async f => {
    f.seed();
    const id = IDS[0];
    f.repo.upsertAsset({ id, isOffline: true, thumbhash: 'old' });
    f.repo.db.exec("CREATE TRIGGER fail_flag BEFORE UPDATE ON decision_availability BEGIN SELECT RAISE(ABORT,'flag fault'); END;");
    assert.throws(() => f.repo.upsertAsset({ id, isOffline: false, thumbhash: 'new' }), /flag fault/);
    assert.equal(f.repo.db.prepare('SELECT thumbhash FROM assets WHERE asset_id=?').get(id).thumbhash, 'old');
    assert.throws(() => f.repo.decisions.assertAvailable([id]), unavailable);
  });
});
