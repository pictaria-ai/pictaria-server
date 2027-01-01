// Whole Enrich runs with several requests open: order, duplicates, a photo that
// is always refused, Cancel and shutdown, memory, and other work that waits for
// the connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ImmichClient } from '../../src/immich.mjs';
import { sampleOutput } from './helpers.mjs';
import { killedRun, photoIds, requestWorld, settle } from './requestWorld.mjs';

const MiB = 1024 * 1024;
const LIMITS = [2, 4, 16];
const each = async (limits, options, body) => {
  for (const limit of limits) await requestWorld({ limit, photos: 40, ...options }, world => body(Object.assign(world, { limit })));
};
const ready = { state: 'ready', reason: null, wait: null, held: false };

// --- Order of the answers. ---

test('answers in reverse, mixed or blocked order save each photo once with its own result', async () => {
  const orders = {
    reverse: open => open.at(-1),
    mixed: (open, i) => open[(i * 7 + 3) % open.length],
    // The oldest request stays open until nothing else is left to send.
    blocked: open => open[1] ?? open[0],
  };
  for (const pick of Object.values(orders)) await each(LIMITS, {}, async world => {
    await world.ramp();
    for (let i = 0; world.runner.isRunning(); i++) {
      assert.ok(world.inFlight() <= world.limit);
      const request = pick(world.open(), i);
      request.ok({ ...sampleOutput(), caption: `This is ${request.photo}` });
      await settle(12);
    }
    assert.equal(world.peak, world.limit);
    assert.equal(new Set(world.sent.map(request => request.photo)).size, 40);
    assert.equal(world.sent.length, 40, 'no photo is sent twice');
    const saved = world.repo.db.prepare("SELECT asset_id,normalized_output_json AS output FROM processing_runs WHERE status='succeeded' ORDER BY asset_id").all();
    assert.equal(saved.length, 40);
    // The first photo was answered before this order began.
    for (const row of saved.slice(1)) assert.equal(JSON.parse(row.output).caption, `This is ${row.asset_id}`);
    assert.deepEqual(world.connection(), ready);
  });
});

test('each log line of a photo says which photo it is about', async () => each([4], { photos: 6 }, async world => {
  const open = await world.ramp();
  open[2].ok(); await settle(); open[0].fail(400); await settle();
  await world.finish();
  const log = world.log();
  assert.ok(log.some(line => /^ *tags \[4\/6\]: /.test(line)));
  assert.ok(log.some(line => /^ *failed \[2\/6\]: /.test(line)));
  assert.deepEqual(world.runner.status().liveCounters, { succeeded: 5, failed: 1 });
}));

// --- A whole library, through the real Immich client. ---

test('a library sweep hands out no photo twice and keeps to its number of photos', async () => {
  for (const limit of LIMITS) for (const maxAnalyzed of [25, 500]) {
    const rows = photoIds(60).map((id, i) => ({ id, type: 'IMAGE', visibility: 'timeline', isTrashed: false, originalFileName: `${id}.jpg`,
      fileCreatedAt: new Date(Date.UTC(2020, 0, 60 - i)).toISOString(), updatedAt: '2026-01-01T00:00:00.000Z' }));
    const downloads = [];
    const immich = new ImmichClient({ baseUrl: 'http://library.test/api', apiKey: 'made-up', fetchImpl: async (input, init) => {
      const url = new URL(input);
      if (url.pathname.endsWith('/search/metadata')) {
        const { page = 1, size = 10, visibility = 'timeline' } = JSON.parse(init.body);
        const found = rows.filter(row => row.visibility === visibility);
        return Response.json({ assets: { items: found.slice((page - 1) * size, page * size), nextPage: page * size < found.length ? String(page + 1) : null } });
      }
      const id = decodeURIComponent(url.pathname.split('/')[3]);
      if (url.pathname.endsWith('/thumbnail')) { downloads.push(id); return new Response(`image-of-${id}`, { headers: { 'content-type': 'image/jpeg' } }); }
      return Response.json(rows.find(row => row.id === id));
    } });
    await requestWorld({ limit, photos: 60, immich }, async world => {
      await world.start({ assetIds: null, maxAnalyzed });
      await world.finish();
      const expected = Math.min(60, maxAnalyzed);
      assert.equal(world.runner.status().error, null);
      assert.equal(downloads.length, expected);
      assert.equal(new Set(downloads).size, expected);
      assert.deepEqual(world.results(), { succeeded: expected });
      assert.equal(world.twice(), 0);
      assert.equal(world.peak, limit);
      // The next sweep finds only what is left.
      await world.start({ assetIds: null, maxAnalyzed });
      await world.finish();
      assert.equal(new Set(downloads).size, downloads.length);
    });
  }
});

test('the failure limit of a photo holds, also for a run that starts right after another', async () => each(LIMITS, { photos: 20 }, async world => {
  const bad = new Set(['p005', 'p006']);
  for (let run = 0; run < 3; run++) {
    await world.start();
    while (world.runner.isRunning()) {
      for (const request of world.open()) { if (bad.has(request.photo)) request.fail(400); else request.ok(); }
      await settle(12);
    }
  }
  assert.deepEqual(world.results(), { failed: 4, succeeded: 18 });
  assert.equal(world.runner.status().counters.skippedFailureLimit, 2);
}));

// --- A photo that is always refused. ---

test('a photo that is always refused stops each run and gets no strike, as with a limit of 1', async () => each([1, ...LIMITS], {}, async world => {
  const serve = async () => { while (world.runner.isRunning() && world.inFlight()) {
    const request = world.open()[0];
    if (request.photo === 'p010') request.fail(429); else request.ok();
    await settle(12);
    // At 1 the run waits once and tries the same photo again.
    if (world.runner.isRunning() && world.connection().state === 'cooldown') await world.advance(31_000);
  } };
  await world.start(); await serve();
  assert.equal(world.runner.isRunning(), false);
  const { succeeded } = world.results();
  assert.ok(succeeded >= 9 && succeeded <= 9 + world.limit, `${succeeded} done`);
  // The next run begins with it, as the one recovery request.
  await world.advance(world.connection().wait);
  const before = world.sent.length;
  await world.start(); await serve();
  assert.deepEqual(world.sent.slice(before).map(request => request.photo), ['p010']);
  assert.equal(world.runner.isRunning(), false);
  assert.equal(world.strikes(), 0);
  assert.equal(world.results().succeeded, succeeded);
  assert.equal(world.connection().wait, 900_000);
}));

// --- Cancel and shutdown at each stage. ---

const pending = () => new Promise(() => {});
const stages = {
  'while an image downloads': async world => {
    world.download = (_id, { signal }) => world.ignoreAbort ? pending()
      : new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
    await world.start(); // the first photo already hangs in its download
    assert.equal(world.sent.length, 0);
  },
  'while an image downloads next to open requests': async world => {
    await world.start();
    let count = 0;
    world.download = (_id, { signal }) => ++count < 2 ? undefined : world.ignoreAbort ? pending()
      : new Promise((_, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
    world.sent[0].ok(); await settle();
    assert.equal(world.inFlight(), 1);
  },
  'with all requests open': async world => { assert.equal((await world.ramp()).length, world.limit); },
  'during the recovery request': async world => {
    for (const request of await world.ramp()) { request.fail(429, 60); await settle(6); }
    await world.advance(61_000);
    await world.start();
    assert.equal(world.inFlight(), 1);
  },
  // The referee starts nothing during a run, but its last request may still be open.
  'while an earlier referee request is open': async world => {
    world.referee = world.scheduler.session(world.provider, 'curate');
    world.referee.run(() => new Promise(resolve => { world.release = resolve; })).catch(() => {});
    await settle();
    await world.start();
    assert.equal(world.sent.length, 0);
  },
};

for (const [name, reach] of Object.entries(stages)) {
  test(`Cancel ${name}: the run ends at once, and no photo counts as failed`, async () => each(LIMITS, {}, async world => {
    await reach(world);
    const before = world.sent.length, { succeeded } = world.results();
    world.runner.cancel();
    await settle(60);
    world.release?.();
    assert.equal(world.runner.isRunning(), false);
    const status = world.runner.status();
    assert.equal(status.cancelled, true);
    assert.equal(status.error, null);
    assert.equal(world.sent.length, before, 'nothing more is sent');
    assert.equal(world.strikes(), 0);
    assert.equal(world.results().succeeded, succeeded);
    assert.equal(world.history().at(-1).status, 'cancelled');
    assert.notEqual(world.connection()?.held, true, 'the connection is free again');
    assert.equal(status.scheduling.state, 'idle');
    // Everything works again afterwards.
    world.download = null;
    world.referee?.close();
    // A recovery request that was cancelled waits fifteen minutes, as today.
    if (world.connection()?.state === 'cooldown') await world.advance(world.connection().wait);
    await world.start();
    await world.finish();
    assert.equal(world.results().succeeded, 40);
    assert.equal(world.twice(), 0);
  }));

  test(`a server shutdown ${name}: waits for a run that ends, and records one that does not`, async () => {
    for (const hangs of [false, true]) await each(LIMITS, {}, async world => {
      world.ignoreAbort = hangs;
      await reach(world);
      const before = world.sent.length, { succeeded } = world.results();
      const open = world.open(), runs = world.history().length;
      let drained = null;
      void world.runner.stop(3000).then(value => { drained = value; });
      await settle(60);
      // A run that only waits ends at once, even if the provider ignores us.
      const waits = name === 'while an earlier referee request is open';
      assert.equal(drained, hangs && !waits ? null : true);
      await world.advance(3000);
      assert.equal(drained, !hangs || waits);
      assert.equal(world.history().length, runs + 1);
      assert.equal(world.history().at(-1).status, drained ? 'cancelled' : 'interrupted');
      // Late answers of a run we gave up on change nothing in its record.
      if (hangs) { for (const request of open) request.ok(); await settle(60); }
      assert.equal(world.history().length, runs + 1);
      assert.equal(world.sent.length, before);
      assert.equal(world.strikes(), 0);
      assert.ok((world.results().succeeded ?? 0) >= (succeeded ?? 0));
      assert.equal(world.twice(), 0);
    });
  });
}

test('Cancel or a shutdown while open requests finish after a rate limit: the run ends at once and keeps the wait', async () => {
  for (const end of [world => world.runner.cancel(), world => void world.runner.stop(3000)]) await each(LIMITS, {}, async world => {
    (await world.ramp())[0].fail(429, 60); await settle();
    const before = world.sent.length;
    end(world); await settle(60);
    assert.equal(world.runner.isRunning(), false);
    assert.equal(world.sent.length, before);
    // The rate limit had already ended this run, so that is its reason.
    assert.match(world.runner.status().error, /^Rate limit reached with/);
    assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: 60_000, held: false });
    assert.deepEqual(world.results(), { failed_infra: world.limit, succeeded: 1 }, 'the refused and the open photos can run again');
  });
});

// --- Memory: one download at a time, and fewer requests with large images. ---

test('images load one at a time, and large images mean fewer requests', async () => {
  for (const [size, source, peak, photos] of [[1, 'preview', 16, 30], [10, 'preview', 7, 12], [10, 'original', 4, 8], [40, 'original', 1, 3]]) {
    await requestWorld({ limit: 16, photos, config: { imageSource: source } }, async world => {
      world.download = async () => { await settle(2); return { data: Buffer.alloc(size * MiB), contentType: 'image/jpeg' }; };
      await world.start({ imageSource: source });
      for (let i = 0; i < 400 && world.runner.isRunning(); i++) { await settle(80); world.open()[0]?.ok(); }
      assert.deepEqual(world.results(), { succeeded: photos });
      assert.equal(world.peakDownloads, 1);
      assert.equal(world.peak, peak, `${size} MiB ${source}`);
    });
  }
});

test('a failed download gives its room back', async () => each([4], {}, async world => {
  world.download = id => { if (Number(id.slice(1)) % 3 === 0) throw Object.assign(new Error('made-up download failure'), { status: 404 }); };
  await world.start();
  await world.finish();
  assert.equal(world.results().succeeded, 27);
  assert.equal(world.results().failed ?? world.results().failed_infra, 13);
  assert.equal(world.runner.isRunning(), false);
}));

// --- Connection checks, and the connection while nothing is open. During a run
// only a connection check can wait for a turn: the referee waits for its end. ---

const checkConnection = world => {
  const done = world.connections.verify('provider:openai_compatible');
  const mine = () => world.open().find(request => !request.photo);
  const answer = async () => {
    assert.equal(world.inFlight(), 1, 'alone on the connection');
    mine().ok({ ok: true });
    return (await done).verified;
  };
  return { sent: () => Boolean(mine()), answer, async passes() { assert.equal(await answer(), true); await settle(); } };
};

test('the connection is free while no request is open, such as during a slow download', async () => each(LIMITS, {}, async world => {
  await world.ramp();
  let go;
  world.download = () => new Promise(resolve => { go = () => resolve(); });
  for (let i = 0; i < 3; i++) { for (const request of world.open()) request.ok(); await settle(); }
  assert.equal(world.inFlight(), 0);
  assert.equal(world.connection().held, false);
  // A connection check gets the turn in the meantime, after five minutes as today.
  const check = checkConnection(world);
  await world.advance(300_000);
  await check.passes();
  world.download = null; go(); await settle();
  await world.finish();
  assert.deepEqual(world.results(), { succeeded: 40 });
}));

test('a connection check gets its turn after at most ten requests, again and again', async () => each(LIMITS, { photos: 90 }, async world => {
  await world.ramp();
  for (let round = 0; round < 3; round++) {
    const from = world.sent.length;
    const check = checkConnection(world);
    await settle();
    for (let i = 0; i < 60 && !check.sent(); i++) { world.open()[0].ok(); await settle(); }
    const more = world.sent.length - from - 1;
    assert.ok(more <= 10, `${more} more photos`);
    await check.passes();
  }
  await world.finish();
  assert.deepEqual(world.results(), { succeeded: 90 });
}));

// With 16 open the ten requests of a turn are used up before the time is.
test('a connection check waits no longer than five minutes, plus the open requests', async () => each([2, 4], {}, async world => {
  await world.ramp();
  await world.advance(200_000);
  for (const request of world.open()) { request.ok(); await settle(6); }
  const check = checkConnection(world);
  await world.advance(99_000); // now just under five minutes
  const before = world.sent.length;
  world.open()[0].ok(); await settle();
  assert.equal(world.sent.length, before + 1, 'the turn goes on');
  await world.advance(1500);
  for (const request of world.open()) { request.ok(); await settle(6); }
  await settle();
  assert.equal(world.sent.length, before + 2, 'the turn was over, so its places were not filled again');
  await check.passes();
  await world.finish();
  assert.deepEqual(world.results(), { succeeded: 40 });
}));

test('a stopped run that still loads a photo does not keep a connection check waiting', async () => each([2, 4], {}, async world => {
  await world.ramp();
  let go;
  world.download = () => new Promise(resolve => { go = () => resolve(); });
  world.open()[0].ok(); await settle(); // its place loads the next photo, slowly
  world.open()[0].fail(429); await settle();
  for (const request of world.open()) { request.ok(); await settle(8); }
  await world.advance(31_000);
  assert.ok(world.runner.isRunning(), 'the run ends when the photo is there');
  const check = checkConnection(world);
  await settle(60);
  await check.passes();
  const before = world.sent.length;
  go(); await settle(60);
  assert.equal(world.runner.isRunning(), false);
  assert.match(world.runner.status().error, /^Rate limit reached with/);
  assert.equal(world.sent.length, before, 'and that photo is not sent');
}));

// --- Our own database fails. ---

const failOnce = (limits, method) => {
  const real = limits[method];
  limits[method] = () => { limits[method] = real; throw new Error('made-up disk error'); };
};

test('an error while storing the connection ends the run with that error and blames no photo', async () => {
  for (const method of ['record', 'release', 'startProvider']) await each(LIMITS, {}, async world => {
    const limits = world.repo.aiLimits;
    if (method !== 'record') {
      await world.start();
      limits[method] = () => { throw new Error('made-up disk error'); };
      world.sent[0].ok(); await settle();
    } else {
      const open = await world.ramp();
      limits[method] = () => { throw new Error('made-up disk error'); };
      open[0].fail(429, 60); await settle();
    }
    for (const request of world.open()) { request.ok(); await settle(8); }
    await settle(60);
    delete limits[method];
    assert.equal(world.runner.isRunning(), false);
    assert.match(world.runner.status().error, /made-up disk error/);
    assert.equal(world.strikes(), 0, method);
  });
});

test('a rate limit stays the reason when the ticket cannot be given back; the wait is stored', async () => each(LIMITS, {}, async world => {
  const open = await world.ramp();
  failOnce(world.repo.aiLimits, 'release');
  open[0].fail(429, 60); await settle();
  for (const request of world.open()) { request.ok(); await settle(8); }
  await settle();
  assert.match(world.runner.status().error, /^Rate limit reached with/);
  assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit });
  // As after a single request: taken until the next start of the server.
  assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'unavailable', wait: 60_000, held: true });
  world.repo.aiLimits.recoverInterrupted();
  assert.equal(world.connection().held, false);
  assert.equal(world.connection().wait, 60_000);
}));

test('a problem that cannot be stored keeps the connection closed until the next start, and blames no photo', async () => {
  for (const [status, retryAfter] of [[429, 3600], [401, null], [404, null]]) await each(LIMITS, {}, async world => {
    const open = await world.ramp();
    failOnce(world.repo.aiLimits, 'record');
    open[0].fail(status, retryAfter); await settle();
    for (const request of world.open()) { request.ok(); await settle(8); }
    await settle();
    assert.match(world.runner.status().error, /made-up disk error/);
    assert.deepEqual(world.results(), { succeeded: world.limit }, `${status}: no photo is blamed`);
    const before = world.sent.length;
    await world.start();
    assert.equal(world.sent.length, before, 'the next run sends nothing');
    // As after a single request whose result cannot be stored: the start of
    // the server turns it into a short wait and one recovery request.
    world.repo.aiLimits.recoverInterrupted();
    await world.advance(31_000);
    await world.start();
    assert.equal(world.inFlight(), 1);
    await world.finish();
    assert.deepEqual(world.results(), { succeeded: 40 });
  });
});

test('a group whose ticket cannot be claimed sends nothing at all', async () => each(LIMITS, {}, async world => {
  await world.start();
  failOnce(world.repo.aiLimits, 'startProvider');
  world.open()[0].ok(); await settle(60); // now the whole group wants to go
  assert.equal(world.sent.length, 1);
  assert.equal(world.runner.isRunning(), false);
  assert.match(world.runner.status().error, /made-up disk error/);
  assert.equal(world.strikes(), 0);
  assert.deepEqual(world.connection(), ready);
}));

test('an error of our own while the recovery request is stored ends a run above 1 with that error', async () => {
  // As the last photo, and with more to come.
  for (const photos of [3, 40]) for (const answer of ['ok', 429]) await requestWorld({ limit: 2, photos }, async world => {
    const [first, second] = await world.ramp();
    first.fail(429); await settle(); second.ok(); await settle();
    await world.advance(31_000);
    const before = world.results();
    await world.start();
    failOnce(world.repo.aiLimits, 'finish');
    if (answer === 'ok') world.open()[0].ok(); else world.open()[0].fail(answer);
    await settle(60);
    assert.equal(world.runner.isRunning(), false);
    assert.equal(world.runner.status().error, 'made-up disk error');
    assert.deepEqual(world.results(), before, 'no photo is blamed');
    assert.equal(world.connection().held, true, 'closed until the next start, as at 1');
  });
});

test('an error of our own while a connection check is stored stops the run as at 1 and blames neither photo nor number', async () => each([2, 4], {}, async world => {
  await world.ramp();
  const check = checkConnection(world);
  for (let i = 0; i < 40 && !check.sent(); i++) { world.open()[0].ok(); await settle(); }
  const before = world.results();
  failOnce(world.repo.aiLimits, 'finish');
  await check.answer(); await settle(60);
  assert.equal(world.runner.isRunning(), false);
  assert.equal(world.runner.status().error, 'AI request in progress.');
  assert.deepEqual(world.results(), before);
}));
