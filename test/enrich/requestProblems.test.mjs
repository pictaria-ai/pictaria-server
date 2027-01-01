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

// The next run completes the photos that the stopped run left.
async function nextRun(world, photos = PHOTOS) {
  const wait = world.connection().wait ?? 0;
  if (wait > 0) await world.advance(wait);
  await world.start();
  assert.equal(world.inFlight(), 1, 'the first request goes alone');
  return { first: world.open()[0].photo, async completes() {
    world.open()[0].ok(); await settle();
    assert.equal(world.inFlight(), Math.min(world.limit, photos - world.results().succeeded), 'several at once again');
    await world.finish();
    assert.equal(world.results().succeeded, photos);
    assert.equal(world.twice(), 0);
    assert.equal(world.runner.status().error, null);
    assert.deepEqual(world.connection(), { state: 'ready', reason: null, wait: null, held: false });
  } };
}

// --- The three lines of the list in the pull request, one test per line. ---

test('429 or 503, with a short or a long wait: the run stops after the open requests have finished, and the next run takes the refused photo', async () => {
  for (const [status, retryAfter, wait] of [[429, null, 30], [503, null, 30], [429, 60, 60], [503, 300, 300], [429, 301, 301], [503, 3600, 3600]]) {
    // With 40 seconds a short wait is over before the open requests finish.
    for (const drain of [5, 40]) await each(LIMITS, {}, async world => {
      const before = await problem(world, request => request.fail(status, retryAfter), drain);
      assert.equal(world.runner.isRunning(), false);
      assert.equal(world.sent.length, before, 'nothing new is sent');
      assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit }, 'late answers are saved and no photo gets a strike');
      assert.equal(world.repo.listJobRuns()[0].retryableFailures, 1);
      assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: (wait - drain) * 1000, held: false });
      assert.match(world.runner.status().error, status === 429 ? /^Rate limit reached with \d+ AI requests at once\./ : /^The AI connection failed with \d+ AI requests at once\./);
      await world.advance(5000);
      assert.equal(world.sent.length, before, 'it does not go on by itself');
      if (wait > 300 || drain > 5) return;
      const next = await nextRun(world);
      assert.equal(next.first, world.sent[1].photo, 'the refused photo');
      await next.completes();
    });
  }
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
    assert.equal(world.runner.status().counters.stopped.interrupted, world.limit);
  });
});

test('a rejected key or a wrong address: the connection pauses and the run stops', async () => {
  for (const [status, reason, message] of [[401, 'auth', /check the API key/], [403, 'auth', /check the API key/],
    [404, 'configuration', /provider and model settings/], [405, 'configuration', /provider and model settings/]]) {
    for (const drain of [5, 40]) await each(LIMITS, {}, async world => {
      const before = await problem(world, request => request.fail(status), drain);
      assert.equal(world.runner.isRunning(), false);
      assert.equal(world.sent.length, before);
      assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit });
      assert.deepEqual(world.connection(), { state: 'paused', reason, wait: null, held: false });
      assert.equal(world.runner.status().counters.stopped.refused, 1);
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

test('the first photo is refused: the run stops at once and does not blame the number', async () => {
  for (const status of [429, 503]) await each(LIMITS, {}, async world => {
    await world.start();
    world.open()[0].fail(status); await settle(60);
    assert.equal(world.runner.isRunning(), false);
    assert.equal(world.runner.status().error, 'AI connection is cooling down. Eligible work can try again afterward.');
    assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: 30_000, held: false });
    assert.deepEqual(world.results(), { failed_infra: 1 });
    await (await nextRun(world)).completes();
  });
});

test('when every open request is refused the longest wait is stored, and every photo is offered again', async () => each(LIMITS, {}, async world => {
  const open = await world.ramp();
  for (const [i, request] of open.entries()) { request.fail(429, 60 + ((i * 7) % open.length) * 10); await settle(6); }
  await settle();
  assert.equal(world.runner.isRunning(), false);
  assert.equal(world.connection().wait, (60 + (open.length - 1) * 10) * 1000);
  assert.deepEqual(world.results(), { failed_infra: world.limit, succeeded: 1 });
  assert.equal(world.repo.listJobRuns()[0].retryableFailures, world.limit);
  await (await nextRun(world)).completes();
}));

test('a failed recovery request at the start of a run stops it with the fifteen-minute wait and no strike', async () => each(LIMITS, {}, async world => {
  await problem(world, request => request.fail(503, 60), 5);
  await nextRun(world);
  const before = world.sent.length;
  world.open()[0].fail(503); await settle(60);
  assert.equal(world.runner.isRunning(), false);
  assert.equal(world.sent.length, before);
  assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: 900_000, held: false });
  assert.deepEqual(world.results(), { failed_infra: 2, succeeded: world.limit });
}));

test('a stricter-prompt retry is not sent after another photo was refused', async () => each(LIMITS, { provider: { retryValidationOnce: true } }, async world => {
  const [first, second] = await world.ramp();
  first.fail(429, 60); await settle();
  const before = world.sent.length;
  second.ok({ not: 'the format' }); await settle();
  for (const request of world.open()) { request.ok(); await settle(8); }
  await settle();
  assert.equal(world.runner.isRunning(), false);
  assert.equal(world.sent.length, before);
  assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit - 1 }, 'the photo is left for the next run');
  await (await nextRun(world)).completes();
}));

// The retry of a photo goes out while the run still hears the first answer.
// Alone or not, it must count as open: it keeps the connection's ticket.
const lone = {
  'the first photo': async world => { await world.start(); await world.advance(100_000); return world.open()[0]; },
  'the last photo': async world => {
    await world.ramp();
    while (world.sent.length < PHOTOS || world.inFlight() > 1) { world.open()[0].ok(); await settle(); }
    await world.advance(100_000);
    return world.open()[0];
  },
};
for (const [which, reach] of Object.entries(lone)) {
  const retry = async world => {
    const request = await reach(world);
    request.ok({ not: 'the format' }); await settle();
    assert.equal(world.inFlight(), 1);
    assert.equal(world.open()[0].photo, request.photo);
    assert.equal(world.connection().held, true, 'the ticket is still out');
    assert.equal(world.runner.status().aiRequests.open, 1);
    return world.sent.length;
  };
  const strict = { provider: { retryValidationOnce: true } };

  test(`the stricter-prompt retry of ${which} is refused as the only open request: the wait or the pause is stored`, async () => {
    for (const [status, retryAfter, stored] of [[429, 120, { state: 'cooldown', reason: 'unavailable', wait: 120_000 }], [401, null, { state: 'paused', reason: 'auth', wait: null }]]) {
      await each(LIMITS, strict, async world => {
        const before = await retry(world), { succeeded = 0 } = world.results();
        world.open()[0].fail(status, retryAfter); await settle(60);
        assert.equal(world.runner.isRunning(), false);
        assert.deepEqual(world.connection(), { ...stored, held: false });
        assert.deepEqual(world.results(), { failed_infra: 1, ...(succeeded ? { succeeded } : {}) });
        // Only one request was ever open with the first photo, so the number is not to blame.
        assert.match(world.runner.status().error, status === 401 ? /check the API key/ : which === 'the first photo' ? /^AI connection is cooling down/ : /^Rate limit reached with/);
        await world.start(); await world.advance(5000);
        assert.equal(world.sent.length, before, 'the next run sends nothing either');
      });
    }
  });

  test(`a connection check waits for the stricter-prompt retry of ${which}`, async () => each(LIMITS, strict, async world => {
    const before = await retry(world);
    const check = world.connections.verify('provider:openai_compatible');
    await settle();
    await world.advance(250_000); // the turn is older than five minutes now
    assert.equal(world.sent.length, before, 'the retry is alone on the connection');
    world.open()[0].ok(); await settle(60);
    const mine = world.open().find(request => !request.photo);
    assert.ok(mine, 'then the check is next');
    assert.equal(world.inFlight(), 1);
    mine.ok({ ok: true });
    assert.equal((await check).verified, true);
    await settle(); await world.finish();
    done(world);
  }));
}

test('a stricter-prompt retry next to other open requests fails first or finishes last: it counts as open until its own answer', async () => {
  const answers = {
    429: { give: request => request.fail(429, 120), connection: { state: 'cooldown', reason: 'unavailable', wait: 120_000 } },
    401: { give: request => request.fail(401), connection: { state: 'paused', reason: 'auth', wait: null } },
    ok: { give: request => request.ok(), connection: { state: 'ready', reason: null, wait: null } },
  };
  // In a full run, only the place that the first try just left is free. Near
  // the end of the library, more places are.
  for (const free of [false, true]) for (const [answer, last] of [['429', false], ['401', false], ['429', true], ['401', true], ['ok', true]]) {
    await each(LIMITS, { provider: { retryValidationOnce: true } }, async world => {
      await world.ramp();
      while (free && (world.sent.length < PHOTOS || world.inFlight() > 2)) { world.open()[0].ok(); await settle(); }
      const [first] = world.open(), open = world.inFlight();
      first.ok({ not: 'the format' }); await settle();
      const retry = world.open().find(request => request.photo === first.photo);
      assert.ok(retry, 'the retry is out');
      assert.equal(world.inFlight(), open, 'next to the others');
      const others = () => world.open().filter(request => request !== retry);
      // Last: the rest of the library is done before the retry is answered.
      while (last && others().length) { others()[0].ok(); await settle(); }
      assert.equal(world.inFlight(), last ? 1 : open);
      assert.equal(world.sent.length, last || free ? PHOTOS + 1 : world.limit + 2);
      assert.equal(world.runner.status().aiRequests.open, world.inFlight());
      assert.deepEqual([world.connection().state, world.connection().held], ['ready', true], 'the ticket is still out');
      const before = world.sent.length, { connection, give } = answers[answer];
      give(retry); await settle();
      assert.deepEqual(world.connection(), { ...connection, held: !last }, `${answer}: stored at once`);
      for (const request of others()) { request.ok(); await settle(8); }
      await settle();
      assert.equal(world.sent.length, before, 'nothing new is sent');
      assert.equal(world.runner.isRunning(), false);
      if (answer === 'ok') return done(world);
      assert.deepEqual(world.connection(), { ...connection, held: false });
      assert.deepEqual(world.results(), { failed_infra: 1, succeeded: last || free ? PHOTOS - 1 : world.limit });
      assert.match(world.runner.status().error, answer === '401' ? /check the API key/ : /^Rate limit reached with/);
    });
  }
});

test('a problem with one photo fails only that photo, also next to a refused one', async () => each(LIMITS, {}, async world => {
  const open = await world.ramp();
  open[0].fail(400); await settle();
  assert.equal(world.inFlight(), world.limit, 'its place is filled');
  open[1].fail(429, 60); await settle();
  const other = world.open()[0];
  other.fail(400); await settle();
  assert.equal(world.strikes(), 2, 'another photo’s rate limit does not decide this record');
  for (const request of world.open()) { request.ok(); await settle(8); }
  await settle();
  assert.deepEqual(world.results(), { failed: 2, failed_infra: 1, succeeded: world.limit - 1 });
  await (await nextRun(world)).completes();
}));

test('a provider that is down from the start costs one request at a time, as today', async () => each([1, ...LIMITS], {}, async world => {
  await world.start();
  for (let i = 0; i < 12 && world.runner.isRunning(); i++) { world.open()[0].fail(400); await settle(); }
  assert.equal(world.sent.length, 8);
  assert.equal(world.peak, 1);
  assert.match(world.runner.status().error, /the first 8 photos all failed/);
  assert.deepEqual(world.runner.status().counters.stopped,
    { failed: 8, refused: 0, interrupted: 0, notStarted: PHOTOS - 8 });
}));

test('a wait and a rejected key: each refused photo is recorded and offered for a retry', async () => {
  for (const order of [[429, 401], [401, 429]]) await each(LIMITS, {}, async world => {
    const open = await world.ramp();
    for (const [i, status] of order.entries()) { open[i].fail(status); await settle(); }
    for (const request of world.open()) { request.ok(); await settle(8); }
    await settle();
    assert.equal(world.results().failed_infra, 2, order.join());
    assert.equal(world.repo.listJobRuns()[0].retryableFailures, 2);
    assert.equal(world.connection().reason, 'auth');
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

test('a slow 400 next to a slow 429: nothing new is sent, whichever text is there first', async () => {
  for (const badPhotoFirst of [true, false]) await each(LIMITS, {}, async world => {
    const open = await world.ramp(), before = world.sent.length;
    const badPhoto = open[0].failSlowly(400), refused = open[1].failSlowly(429, 60);
    await settle();
    (badPhotoFirst ? badPhoto : refused)(); await settle();
    assert.equal(world.runner.isRunning(), true);
    assert.equal(world.connection().held, true);
    assert.equal(world.connection().state, badPhotoFirst ? 'ready' : 'cooldown');
    for (const request of open.slice(2)) { request.ok(); await settle(8); }
    await settle();
    assert.equal(world.sent.length, before, 'the other text is still missing');
    (badPhotoFirst ? refused : badPhoto)(); await settle(60);
    assert.equal(world.sent.length, before);
    assert.equal(world.runner.isRunning(), false);
    assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: 60_000, held: false });
    assert.deepEqual(world.results(), { failed: 1, failed_infra: 1, succeeded: world.limit - 1 }, 'only the 400 is a strike');
    await (await nextRun(world)).completes();
  });
});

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

test('a page of photos that was cut short because the run ended is not taken for the end of the library', async () => {
  let found;
  const cut = new Promise(resolve => { found = resolve; });
  const row = id => ({ id, originalPath: `${id}.jpg` });
  const asked = [];
  const list = async ({ offset, shouldStop }) => {
    asked.push(offset);
    if (offset === 0) return photoIds(3).map(row);
    await cut;
    return shouldStop() ? [row('p001')] : photoIds(6).slice(3).map(row);
  };
  await requestWorld({ limit: 2, photos: 6, immich: { listImageAssets: list } }, async world => {
    await world.start({ assetIds: undefined, limit: 3, maxAnalyzed: 6 });
    world.open()[0].ok(); await settle();
    world.open()[0].ok(); await settle(); // its place waits for the next page
    world.open()[0].fail(401); await settle();
    found(); await settle(60);
    assert.equal(world.runner.isRunning(), false);
    assert.deepEqual(asked, [0, 3]);
    assert.match(world.runner.status().error, /check the API key/);
    assert.ok(!world.log().some(line => line.includes('no more assets to scan')));
  });
});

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
