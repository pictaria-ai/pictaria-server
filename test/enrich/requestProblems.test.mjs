// Each kind of connection problem while several Enrich requests are open does
// what its kind does in a run that sends one request at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ImmichClient } from '../../src/immich.mjs';
import { killedRun, photoIds, requestWorld, settle } from './requestWorld.mjs';

const LIMITS = [2, 4, 16];
const PHOTOS = 40;
const done = (world, photos = PHOTOS) => {
  assert.deepEqual(world.results(), { succeeded: photos });
  assert.equal(world.twice(), 0);
  assert.equal(world.runner.status().error, null);
  assert.deepEqual(world.connection(), { state: 'ready', reason: null, wait: null, held: false });
};
// One problem, then the other open requests answer after `seconds`.
async function problem(world, cause, seconds) {
  const open = await world.ramp();
  assert.equal(open.length, world.limit);
  cause(open[0]);
  await settle();
  const before = world.sent.length;
  assert.equal(world.connection().held, true, 'stored while the others are open');
  await world.advance(seconds * 1000);
  for (const request of world.open()) { request.ok(); await settle(8); }
  await settle();
  return before;
}
const each = (limits, options, body) => Promise.resolve().then(async () => {
  for (const limit of limits) await requestWorld({ limit, photos: PHOTOS, ...options }, world => body(Object.assign(world, { limit })));
});

// --- The four lines of the list in the pull request, one test per line. ---

test('429 or 503 with a wait of up to five minutes: one shared wait, one recovery request, and the run goes on', async () => {
  for (const [status, retryAfter, wait] of [[429, null, 30], [503, null, 30], [429, 60, 60], [503, 300, 300]]) {
    await each(LIMITS, {}, async world => {
      const before = await problem(world, request => request.fail(status, retryAfter), 5);
      assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: (wait - 5) * 1000, held: false });
      assert.equal(world.results().succeeded, world.limit, 'late answers are saved');
      await world.advance((wait - 6) * 1000);
      assert.equal(world.sent.length, before, 'silent for the whole wait');
      await world.advance(1500);
      assert.equal(world.sent.length, before + 1, 'one recovery request');
      assert.equal(world.sent.at(-1).photo, world.sent[1].photo, 'it is the refused photo’s own retry');
      await world.advance(5000);
      assert.equal(world.inFlight(), 1, 'alone until it is answered');
      world.sent.at(-1).ok(); await settle();
      assert.equal(world.inFlight(), world.limit, 'several at once again');
      await world.finish();
      done(world);
    });
  }
});

test('429 or 503 with a wait that runs out while the others finish: the recovery request goes at once', async () => each(LIMITS, {}, async world => {
  const before = await problem(world, request => request.fail(429), 40);
  assert.equal(world.sent.length, before + 1);
  assert.equal(world.inFlight(), 1);
  await world.finish();
  done(world);
}));

test('429 or 503 with a longer wait: the run stops after the open requests have finished', async () => {
  for (const [status, retryAfter] of [[429, 301], [503, 3600]]) for (const drain of [5, 40]) await each(LIMITS, {}, async world => {
    const before = await problem(world, request => request.fail(status, retryAfter), drain);
    assert.equal(world.runner.isRunning(), false);
    assert.equal(world.sent.length, before);
    assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit });
    assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: (retryAfter - drain) * 1000, held: false });
    assert.match(world.runner.status().error, /AI/);
  });
});

test('timeout, network failure or another server error: the run stops after the open requests have finished', async () => {
  for (const cause of [request => request.fail(500), request => request.fail(502), request => request.fail(504), request => request.lose()]) {
    // After 40 seconds the 30-second wait is over. The run must still stop.
    for (const drain of [5, 40]) await each(LIMITS, {}, async world => {
      const before = await problem(world, cause, drain);
      assert.equal(world.runner.isRunning(), false);
      assert.equal(world.sent.length, before);
      assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit });
      assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: (30 - drain) * 1000, held: false });
      assert.ok(world.runner.status().error);
    });
  }
  await each(LIMITS, {}, async world => {
    const open = await world.ramp();
    for (const request of open.slice(1)) request.ok();
    await settle();
    await world.advance(301_000); // the provider's own time limit
    assert.equal(world.runner.isRunning(), false);
    assert.deepEqual(world.results(), { failed_infra: world.limit, succeeded: world.limit });
  });
});

test('a rejected key or a wrong address: the connection pauses and the run stops', async () => {
  for (const [status, reason, message] of [[401, 'auth', /check the API key/], [403, 'auth', /check the API key/], [404, 'configuration', /provider and model settings/]]) {
    for (const drain of [5, 40]) await each(LIMITS, {}, async world => {
      const before = await problem(world, request => request.fail(status), drain);
      assert.equal(world.runner.isRunning(), false);
      assert.equal(world.sent.length, before);
      assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit });
      assert.deepEqual(world.connection(), { state: 'paused', reason, wait: null, held: false });
      assert.match(world.runner.status().error, message);
    });
  }
});

// --- Mixed problems and their order. ---

test('a rejected key wins over a wait and names the message, in both orders', async () => {
  for (const keyFirst of [true, false]) await each(LIMITS, {}, async world => {
    const [first, second, ...rest] = await world.ramp();
    if (keyFirst) { first.fail(401); await settle(); second.fail(429, 60); }
    else { first.fail(429, 60); await settle(); second.fail(401); }
    await settle();
    for (const request of rest) request.ok();
    await settle();
    assert.equal(world.runner.isRunning(), false);
    assert.match(world.runner.status().error, /check the API key/);
    assert.deepEqual(world.connection(), { state: 'paused', reason: 'auth', wait: 60_000, held: false });
    assert.equal(world.strikes(), 0);
    assert.equal(world.results().succeeded, world.limit - 1);
  });
});

test('a late success never clears a 401, 429 or 503, whichever comes first', async () => {
  for (const [status, state] of [[401, 'paused'], [429, 'cooldown'], [503, 'cooldown']]) for (const successFirst of [true, false]) {
    await each(LIMITS, {}, async world => {
      const [first, second] = await world.ramp();
      if (successFirst) { second.ok(); await settle(); first.fail(status); } else { first.fail(status); await settle(); second.ok(); }
      await settle();
      for (const request of world.open()) { request.ok(); await settle(8); }
      assert.equal(world.connection().state, state);
      assert.equal(world.connection().held, false);
      assert.equal(world.strikes(), 0);
    });
  }
});

test('when every open request is refused there is one wait, the longest, and one recovery request', async () => each([2, 4], {}, async world => {
  const open = await world.ramp();
  for (const [i, request] of open.entries()) { request.fail(429, 60 + i * 20); await settle(6); }
  const before = world.sent.length, longest = 60 + (open.length - 1) * 20;
  assert.equal(world.connection().wait, longest * 1000);
  await world.advance((longest - 1) * 1000);
  assert.equal(world.sent.length, before);
  await world.advance(1500);
  assert.equal(world.sent.length, before + 1);
  assert.equal(world.log().filter(line => line.startsWith('AI connection is cooling down — retrying in')).length, 1);
  await world.finish();
  done(world);
}));

test('a failed recovery request stops the run with the fifteen-minute wait and no strike', async () => each(LIMITS, {}, async world => {
  await problem(world, request => request.fail(503, 60), 5);
  await world.advance(56_000);
  assert.equal(world.inFlight(), 1);
  const before = world.sent.length;
  world.open()[0].fail(503); await settle(60);
  assert.equal(world.runner.isRunning(), false);
  assert.equal(world.sent.length, before);
  assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: 900_000, held: false });
  assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit });
}));

test('a stricter-prompt retry waits with the others while another photo is refused', async () => each(LIMITS, { provider: { retryValidationOnce: true } }, async world => {
  const [first, second] = await world.ramp();
  first.fail(429, 60); await settle();
  const before = world.sent.length;
  second.ok({ not: 'the format' }); await settle();
  for (const request of world.open()) { request.ok(); await settle(8); }
  assert.equal(world.sent.length, before, 'the retry is not sent during the wait');
  await world.advance(61_000);
  assert.equal(world.sent.length, before + 1);
  await world.finish();
  done(world);
}));

test('a problem with one photo fails only that photo, also next to a refused one', async () => each(LIMITS, {}, async world => {
  const open = await world.ramp();
  open[0].fail(400); await settle();
  assert.equal(world.inFlight(), world.limit, 'its place is filled');
  open[1].fail(429, 60); await settle();
  const other = world.open()[0];
  other.fail(400); await settle();
  assert.equal(world.strikes(), 2, 'another photo’s rate limit does not decide this record');
  assert.equal(world.results().failed_infra, undefined);
  for (const request of world.open()) { request.ok(); await settle(8); }
  await world.finish();
  assert.deepEqual(world.results(), { failed: 2, succeeded: PHOTOS - 2 });
  assert.equal(world.runner.status().error, null);
}));

test('a provider that is down from the start costs one request at a time, as today', async () => each([1, ...LIMITS], {}, async world => {
  await world.start();
  for (let i = 0; i < 12 && world.runner.isRunning(); i++) { world.open()[0].fail(400); await settle(); }
  assert.equal(world.sent.length, 8);
  assert.equal(world.peak, 1);
  assert.match(world.runner.status().error, /the first 8 photos all failed/);
}));

test('a refused photo whose next try does not come is recorded and offered for a retry; Cancel records nothing', async () => {
  // A wait and a rejected key, in both orders.
  for (const order of [[429, 401], [401, 429]]) await each(LIMITS, {}, async world => {
    const open = await world.ramp();
    for (const [i, status] of order.entries()) { open[i].fail(status); await settle(); }
    for (const request of world.open()) { request.ok(); await settle(8); }
    await settle();
    assert.equal(world.results().failed_infra, 2, order.join());
    assert.equal(world.repo.listJobRuns()[0].retryableFailures, 2);
    assert.equal(world.connection().reason, 'auth');
  });
  // Every open request is refused, and then the recovery request fails.
  await each(LIMITS, {}, async world => {
    for (const request of await world.ramp()) { request.fail(429); await settle(6); }
    await world.advance(31_000);
    world.open()[0].fail(500); await settle();
    assert.deepEqual(world.results(), { failed_infra: world.limit, succeeded: 1 });
    assert.equal(world.runner.isRunning(), false);
  });
  await each(LIMITS, {}, async world => {
    for (const request of await world.ramp()) { request.fail(429); await settle(6); }
    await world.advance(5000);
    world.runner.cancel(); await settle(60);
    assert.deepEqual(world.results(), { succeeded: 1 });
  });
});

test('from an error status on nothing new is sent, also while the text of the answer is still coming', async () => {
  for (const [status, retryAfter, state] of [[429, 3600, 'cooldown'], [401, null, 'paused'], [500, null, 'cooldown']]) await each(LIMITS, {}, async world => {
    const open = await world.ramp(), before = world.sent.length;
    const rest = open[0].failSlowly(status, retryAfter);
    await settle();
    for (const request of open.slice(1)) { request.ok(); await settle(8); }
    await settle();
    assert.equal(world.sent.length, before, `${status}: nothing new`);
    rest(); await settle();
    assert.equal(world.sent.length, before);
    assert.equal(world.runner.isRunning(), false);
    assert.deepEqual([world.connection().state, world.connection().held], [state, false]);
  });
  // A problem with one photo: the others go on when that is clear.
  await each(LIMITS, {}, async world => {
    const open = await world.ramp(), before = world.sent.length;
    const rest = open[0].failSlowly(400);
    await settle();
    open[1].ok(); await settle();
    assert.equal(world.sent.length, before);
    rest(); await settle();
    assert.equal(world.inFlight(), world.limit);
    await world.finish();
    assert.deepEqual(world.results(), { failed: 1, succeeded: PHOTOS - 1 });
  });
});

test('a photo that was refused once does not take the recovery place with its stricter-prompt retry', async () => each([4], { provider: { retryValidationOnce: true } }, async world => {
  const [p2, p3, p4, p5] = await world.ramp();
  p2.fail(429); await settle(); p3.fail(429); await settle(); p4.ok(); p5.ok(); await settle();
  await world.advance(31_000);
  world.open()[0].ok(); await settle(); // p002 recovers, and p003 goes again
  const [again, p6, ...others] = world.open();
  assert.deepEqual([again.photo, p6.photo], ['p003', 'p006']);
  p6.fail(429); await settle();
  again.ok({ nonsense: true }); await settle();
  for (const request of others) request.ok();
  await settle(); await world.advance(31_000);
  assert.deepEqual(world.open().map(request => request.photo), ['p006']);
  await world.finish();
  done(world);
}));

test('a run that ends while it looks for more photos loads and blames none of them', async () => {
  let found;
  const pages = new Promise(resolve => { found = resolve; });
  const list = async ({ offset }) => { if (offset > 0) await pages; return photoIds(6).slice(offset, offset + 3).map(id => ({ id, originalPath: `${id}.jpg` })); };
  await requestWorld({ limit: 2, photos: 6, immich: { listImageAssets: list } }, async world => {
    const loaded = [];
    world.download = async id => { loaded.push(id); if (loaded.length > 3) throw Object.assign(new Error('made-up download failure'), { name: 'ImmichApiError', status: 404 }); };
    await world.start({ assetIds: undefined, limit: 3, maxAnalyzed: 6 });
    world.open()[0].ok(); await settle();
    world.open()[0].ok(); await settle(); // its place waits for the next page
    world.open()[0].fail(401); await settle();
    found(); await settle(60);
    assert.equal(world.runner.isRunning(), false);
    assert.deepEqual(loaded, ['p001', 'p002', 'p003']);
    assert.deepEqual(world.results(), { failed_infra: 1, succeeded: 2 });
  });
});

test('a photo that is discarded while it waits is not sent, also if it was refused before', async () => {
  for (const which of ['refused', 'waiting']) await each([2, 4], { photos: 12 }, async world => {
    // Only a photo that failed before can be discarded.
    for (const id of world.ids) world.repo.upsertAsset({ id, originalPath: `${id}.jpg` });
    for (const id of world.ids) world.repo.recordProcessingRun({ assetId: id, provider: 'openai_compatible', model: 'another-model',
      promptVersion: 'v1', taxonomyVersion: 'v1', status: 'failed', error: 'made-up failure' });
    const open = await world.ramp(), refused = open[0].photo;
    open[0].fail(429); await settle();
    for (const request of open.slice(1)) { request.ok(); await settle(8); }
    const sent = world.sent.map(request => request.photo);
    const photo = which === 'refused' ? refused : world.ids.find(id => !sent.includes(id));
    assert.equal(world.repo.discardAssets([photo]).discarded, 1);
    const before = world.sent.length;
    await world.advance(31_000);
    assert.equal(world.inFlight(), 1, 'another photo is the recovery request');
    await world.finish();
    assert.ok(!world.sent.slice(before).some(request => request.photo === photo), which);
    assert.deepEqual(world.results(), { failed: 12, succeeded: 11 });
    assert.ok(world.log().some(line => line.endsWith(`skipping ${photo}; discarded from enrichment`)));
    const { analyzed, succeeded, failed, skippedDiscarded } = world.runner.status().counters;
    assert.deepEqual({ analyzed, succeeded, failed, skippedDiscarded }, { analyzed: 11, succeeded: 11, failed: 0, skippedDiscarded: 1 });
    assert.deepEqual(world.connection(), { state: 'ready', reason: null, wait: null, held: false });
  });
});

test('a refused photo is recorded when a connection check finds a rejected key before its next try', async () => each([2, 4], {}, async world => {
  const open = await world.ramp();
  const check = world.connections.verify('provider:openai_compatible');
  open[0].fail(429); await settle();
  // The wait runs out while another photo is still open, so the check is next.
  await world.advance(31_000);
  for (const request of open.slice(1)) { request.ok(); await settle(8); }
  assert.equal(world.inFlight(), 1);
  assert.equal(world.open()[0].photo, undefined, 'the check, not a photo');
  world.open()[0].fail(401); await check; await settle(60);
  assert.equal(world.runner.isRunning(), false);
  assert.match(world.runner.status().error, /check the API key/);
  assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit });
  assert.equal(world.repo.listJobRuns()[0].retryableFailures, 1);
  assert.equal(world.strikes(), 0);
}));

test('a library sweep asks Immich for nothing more once the run has ended', async () => {
  const ids = photoIds(120), asked = { photos: 0, pages: 0 };
  let list = null; // while set, answers about photos wait
  const asset = id => ({ id, ownerId: 'made-up-owner', type: 'IMAGE', visibility: 'timeline', isTrashed: false, originalPath: `${id}.jpg`,
    fileCreatedAt: new Date(1_700_000_000_000 - Number(id.slice(1)) * 1000).toISOString(), updatedAt: '2026-01-01T00:00:00.000Z' });
  const immich = new ImmichClient({ baseUrl: 'http://immich.test/api', apiKey: 'made-up-key', fetchImpl: async (input, init) => {
    const url = String(input), id = /assets\/(p\d+)/.exec(url)?.[1];
    if (url.includes('/search/metadata')) {
      asked.pages++;
      const { visibility, updatedAfter } = JSON.parse(init.body);
      return Response.json({ assets: { items: visibility === 'timeline' && !updatedAfter ? ids.map(asset) : [], nextPage: null } });
    }
    if (url.includes('/thumbnail')) return new Response(`image-of-${id}`, { headers: { 'content-type': 'image/jpeg' } });
    asked.photos++;
    await list;
    // All but the first three have gone to the trash since the list was made.
    return Response.json({ ...asset(id), isTrashed: Number(id.slice(1)) > 3 });
  } });
  await requestWorld({ limit: 2, photos: 120, immich }, async world => {
    await world.start({ assetIds: undefined, maxAnalyzed: 100 });
    for (let i = 0; i < 40 && !world.inFlight(); i++) await world.advance(250);
    world.open()[0].ok(); await settle(60);
    let answer;
    list = new Promise(resolve => { answer = resolve; });
    world.open()[0].ok(); await settle(60);
    world.open()[0].fail(401); await settle(60);
    const before = { ...asked };
    answer(); await settle(200);
    assert.equal(world.runner.isRunning(), false);
    assert.deepEqual(asked, before);
    assert.match(world.runner.status().error, /check the API key/);
    assert.ok(!world.log().some(line => line.includes('no more assets to scan')), 'the key ended the run, not the library');
  });
});

// --- The process ends while requests are open. ---

for (const [scene, expected, what] of [
  ['wait', { state: 'cooldown', reason: 'interrupted' }, 'a one-hour wait'],
  ['key', { state: 'paused', reason: 'auth' }, 'a one-hour wait and a rejected key'],
]) {
  test(`${what}, stored while requests are open, survive a killed process`, async t => {
    for (const limit of [4, 16]) {
      const end = await killedRun(t, scene, { limit, photos: PHOTOS });
      assert.ok(end.open >= limit - 2 && end.connection.held, 'requests were open');
      await requestWorld({ limit, photos: PHOTOS, dir: end.dir, now: end.now + 5000 }, async world => {
        world.repo.aiLimits.recoverInterrupted();
        assert.deepEqual(world.connection(), { ...expected, wait: end.connection.wait - 5000, held: false });
        assert.deepEqual(world.results(), end.results, 'finished photos are kept');
        assert.throws(() => world.connections.assertAvailable(world.provider));
        const check = await world.connections.verify('provider:openai_compatible');
        assert.equal(check.verified, false);
        assert.equal(world.sent.length, 0, 'nothing is sent during the hour');
      });
    }
  });
}

test('a process killed with requests open loses only the open photos', async t => {
  const end = await killedRun(t, 'open', { limit: 4, photos: 12 });
  assert.equal(end.open, 4);
  await requestWorld({ limit: 4, photos: 12, dir: end.dir, now: end.now + 5000 }, async world => {
    world.repo.aiLimits.recoverInterrupted();
    assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'interrupted', wait: 30_000, held: false });
    await world.advance(30_000);
    await world.start();
    assert.equal(world.inFlight(), 1, 'the first request after a restart goes alone');
    await world.finish();
    done(world, 12);
  });
});
