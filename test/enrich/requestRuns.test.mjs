// Whole Enrich runs with several requests open: order, duplicates, photos that
// are always refused, the step down to one at a time, Cancel and shutdown,
// memory, and other work that waits for the connection.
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

// --- Photos that are always refused, and a provider that allows fewer. ---

test('after a wait the refused photos go first, the oldest of them as the recovery request', async () => each([4], {}, async world => {
  const [p2, p3, p4, p5] = await world.ramp();
  p5.fail(429, 60); await settle();
  p3.ok(); await settle(); // p006 takes its place and waits
  p4.fail(429, 60); await settle();
  p2.ok(); await settle(); // p007
  const before = world.sent.length;
  await world.advance(61_000);
  assert.deepEqual(world.sent.slice(before).map(request => request.photo), ['p004']);
  world.sent.at(-1).ok(); await settle();
  assert.deepEqual(world.sent.slice(before, before + 4).map(request => request.photo), ['p004', 'p005', 'p006', 'p007']);
}));

for (const [name, { limit, photos, refused, atOnce = Infinity, waits }] of Object.entries({
  'one photo': { limit: 4, photos: 40, refused: ['p010'], waits: 1 },
  'one photo, 16 at once': { limit: 16, photos: 60, refused: ['p010'], waits: 1 },
  'five photos': { limit: 4, photos: 60, refused: ['p010', 'p013', 'p020', 'p030', 'p031'], waits: 1 },
  'five photos, 16 at once': { limit: 16, photos: 60, refused: ['p010', 'p013', 'p020', 'p030', 'p031'], waits: 1 },
  'one photo, and the provider allows three at once, limit 4': { limit: 4, photos: 120, refused: ['p014'], atOnce: 3, waits: 4 },
  'one photo, and the provider allows three at once, limit 8': { limit: 8, photos: 120, refused: ['p015'], atOnce: 3, waits: 4 },
  'five photos, and the provider allows three at once': { limit: 8, photos: 120, refused: ['p010', 'p013', 'p020', 'p030', 'p031'], atOnce: 3, waits: 4 },
})) {
  test(`always refused: ${name}. The run stops after few waits and blames no photo`, async () => requestWorld({ limit, photos }, async world => {
    await world.start();
    const left = new Set(); // refused, and no answer since
    await world.serve({ refuse: (request, busy) => {
      const no = refused.includes(request.photo) || busy >= atOnce;
      if (no) left.add(request.photo); else left.delete(request.photo);
      return no;
    } });
    assert.equal(world.runner.isRunning(), false);
    // After the step down the run ends like a run with a limit of 1.
    assert.match(world.runner.status().error, world.runner.status().aiRequests.steppedDown
      ? /cooling down/ : new RegExp(`^Rate limit reached with ${limit} AI requests at once\\. If this repeats, lower that number`));
    assert.equal(world.runner.status().aiRequests.steppedDown, atOnce < limit);
    assert.ok(world.waits <= waits, `${world.waits} waits`);
    assert.equal(world.strikes(), 0);
    assert.equal(world.results().failed_infra, left.size, 'each refused photo is offered for a retry');
    assert.equal(world.twice(), 0);
    assert.equal(world.connection().state, 'cooldown');
    assert.ok(world.connection().wait > 800_000);
  }));
}

const narrow = { refuse: (_request, busy) => busy >= 1 }; // a provider that allows one at a time
const stepDown = async world => {
  await world.start();
  await world.serve({ ...narrow, until: () => world.runner.status().aiRequests.steppedDown && world.inFlight() === 1 });
  assert.ok(world.runner.isRunning());
  return world.sent.length;
};

test('after three refused tries in a row the run finishes one at a time', async () => each(LIMITS, {}, async world => {
  const before = await stepDown(world);
  assert.equal(world.waits, 3);
  world.peak = 1;
  await world.serve(narrow);
  assert.equal(world.peak, 1, 'never two at once again');
  assert.equal(world.waits, 3, 'and no further wait');
  assert.ok(world.sent.length > before);
  assert.deepEqual(world.results(), { succeeded: 40 });
  assert.equal(world.twice(), 0);
  assert.deepEqual(world.connection(), ready);
  const { limit, steppedDown, open, notice } = world.runner.status().aiRequests;
  assert.deepEqual({ limit, steppedDown, open }, { limit: world.limit, steppedDown: true, open: 0 });
  assert.match(notice, /kept refusing requests with \d+ at once, so the rest of this run went one at a time\./);
  // The next run tries the number from Settings again.
  await world.start({ skipAnySuccessful: false, assetIds: ['n1', 'n2', 'n3'] });
  assert.deepEqual(world.runner.status().aiRequests, { limit: world.limit, steppedDown: false, open: 1, hint: null, notice: null });
}));

test('a slow refusal counts for the group it was sent with', async () => each([2, 4], { photos: 90 }, async world => {
  await world.ramp();
  for (let round = 1; round <= 3; round++) {
    assert.equal(world.runner.status().aiRequests.steppedDown, false);
    // The first request waits in the provider's own queue while the others
    // finish more photos than the limit, and is refused after all.
    const [slow] = world.open();
    for (let i = 0; i < 2 * world.limit; i++) { world.open().find(request => request !== slow).ok(); await settle(); }
    slow.fail(429);
    await settle();
    for (const request of world.open()) { request.ok(); await settle(6); }
    await world.advance(31_000);
    assert.equal(world.inFlight(), 1);
    world.open()[0].ok(); await settle();
  }
  assert.equal(world.runner.status().aiRequests.steppedDown, true);
  assert.equal(world.inFlight(), 1);
  await world.finish();
  assert.deepEqual(world.results(), { succeeded: 90 });
}));

test('a refused request that was open alone says nothing about the number', async () => {
  // Nothing has succeeded yet, so the run still sends one at a time.
  await each(LIMITS, {}, async world => {
    await world.start();
    for (let i = 0; i < 4; i++) {
      world.open()[0].fail(429); await settle();
      await world.advance(31_000);
      world.open()[0].fail(400); await settle();
    }
    assert.equal(world.peak, 1);
    assert.equal(world.runner.status().aiRequests.steppedDown, false);
  });
  // Images so large that only one fits.
  await requestWorld({ limit: 4, photos: 10, config: { imageSource: 'original' } }, async world => {
    world.download = async () => ({ data: Buffer.alloc(40 * MiB), contentType: 'image/jpeg' });
    await world.start({ imageSource: 'original' });
    for (let i = 0; i < 4; i++) {
      world.open()[0].fail(429); await settle(80);
      await world.advance(31_000); await settle(80);
      world.open()[0].ok(); await settle(80);
    }
    assert.equal(world.peak, 1);
    assert.deepEqual([world.runner.status().aiRequests.steppedDown, world.runner.status().aiRequests.notice], [false, null]);
  });
});

// What counts as a refused try, step by step. `N` is the number from Settings.
// Each step ends with the count that the run must have then.
const refuse = async (world, ...requests) => { for (const request of requests) request.fail(429); await settle(); for (const request of world.open()) { request.ok(); await settle(6); } await settle(); };
const good = async (world, answers) => { for (let i = 0; i < answers; i++) { world.open()[0].ok(); await settle(); } };
const recover = async world => { await world.advance(31_000); assert.equal(world.inFlight(), 1, 'one recovery request alone'); world.open()[0].ok(); await settle(); };
const holdDownloads = world => { const held = []; world.download = () => new Promise(resolve => held.push(() => resolve())); return held; };
const letGo = async (world, held) => { world.download = null; for (const go of held.splice(0)) go(); await settle(); };
const allRefused = async world => { await refuse(world, ...world.open()); };
const cases = {
  'every group is refused': [4, [[allRefused, 1], [recover, 1], [allRefused, 2], [recover, 2], [allRefused, 3]]],
  'only the fourth of four is refused, each time': [4, [1, 2, 3].flatMap(count => [[world => refuse(world, world.open()[3]), count], [recover, count]])],
  'two photos fail before the first success': [2, [
    [async world => { await refuse(world, ...world.open()); }, 1], [recover, 1], [allRefused, 2], [recover, 2], [allRefused, 3]], [400, 400]],
  'the first two succeed and the third is refused, each time': [2, [1, 2, 3, 4].flatMap(() => [
    [async world => { await good(world, 1); await refuse(world, world.open()[1]); }, 0], [recover, 0]])],
  'the first one is refused after many later ones succeeded': [2, [
    [async world => { const [slow] = world.open(); for (let i = 0; i < 6; i++) { world.open().find(request => request !== slow).ok(); await settle(); } await refuse(world, slow); }, 1],
    [recover, 1], [allRefused, 2]]],
  'many good answers, and then one that is refused alone': [2, [
    [allRefused, 1], [recover, 1], [allRefused, 2], [recover, 2], [world => good(world, 22), 2],
    [async world => {
      const held = holdDownloads(world);
      await good(world, 2); held.shift()(); await settle();
      assert.equal(world.inFlight(), 1); await refuse(world, world.open()[0]); await letGo(world, held);
    }, 0], [recover, 0], [allRefused, 1]]],
  'one that is refused alone, before several were open': [2, [
    [allRefused, 1],
    [async world => {
      const held = holdDownloads(world);
      await recover(world);
      assert.equal(world.inFlight(), 1); await refuse(world, world.open()[0]); await letGo(world, held);
    }, 1], [recover, 1], [allRefused, 2]]],
  'a connection check tests the connection in place of the recovery request': [2, [
    [allRefused, 1], [recover, 1], [world => good(world, 4), 1],
    [async world => {
      const check = checkConnection(world);
      const [first, second] = world.open();
      first.fail(429); await settle(); await world.advance(31_000); second.ok(); await settle();
      await check.passes();
    }, 0], [allRefused, 1]]],
  'a discarded photo takes no place': [2, [
    [allRefused, 1],
    [async world => { world.repo.db.prepare("UPDATE assets SET enrich_discarded_at='2026-01-01' WHERE asset_id='p003'").run(); await recover(world); }, 1],
    [world => refuse(world, world.open()[1]), 2]]],
};
for (const [name, [limit, steps, before = []]] of Object.entries(cases)) {
  test(`counting refused tries: ${name}`, async () => requestWorld({ limit, photos: 90 }, async world => {
    await world.start();
    for (const status of before) { world.open()[0].fail(status); await settle(); }
    world.open()[0].ok(); await settle();
    assert.equal(world.inFlight(), limit);
    for (const [i, [step, count]] of steps.entries()) {
      await step(world);
      assert.equal(world.runner.requestGate.refusedTries, count, `after step ${i + 1}`);
      assert.equal(world.runner.status().aiRequests.steppedDown, count >= 3);
    }
    await world.finish();
    assert.equal(world.twice(), 0);
    assert.equal(world.runner.status().error, null);
  }));
}

test('tries that are not in a row do not add up', async () => each([4], { photos: 120 }, async world => {
  let refusals = 0, healthy = 0;
  await world.start();
  // One refusal, then twenty good answers, over and over.
  await world.serve({ seconds: 2, refuse: () => { if (++healthy % 21) return false; refusals++; return true; } });
  assert.ok(refusals >= 5);
  assert.equal(world.runner.status().aiRequests.steppedDown, false);
  assert.deepEqual(world.results(), { succeeded: 120 });
}));

test('a rate limit after the step down is handled as in a run with a limit of 1', async () => each(LIMITS, {}, async world => {
  await stepDown(world);
  world.open()[0].ok(); await settle(); // the recovery request of the third wait
  world.open()[0].fail(429, 60); await settle();
  const before = world.sent.length;
  await world.advance(59_000);
  assert.equal(world.sent.length, before);
  await world.advance(2000);
  assert.equal(world.sent.length, before + 1);
  world.sent.at(-1).ok(); await settle();
  assert.equal(world.inFlight(), 1);
  await world.finish();
  assert.deepEqual(world.results(), { succeeded: 40 });
}));

test('a process killed after the step down keeps the finished photos; the next run completes the rest', async t => {
  const end = await killedRun(t, 'steppedDown', { limit: 4, photos: 40 });
  assert.equal(end.open, 1);
  await requestWorld({ limit: 4, photos: 40, dir: end.dir, now: end.now + 60_000 }, async world => {
    world.repo.aiLimits.recoverInterrupted();
    assert.deepEqual(world.results(), end.results);
    // It was the recovery request that the kill interrupted.
    assert.deepEqual(world.connection(), { state: 'cooldown', reason: 'interrupted', wait: 900_000, held: false });
    await world.advance(900_000);
    await world.start();
    await world.finish();
    assert.deepEqual(world.results(), { succeeded: 40 });
    assert.equal(world.twice(), 0);
  });
});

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
  'while open requests finish after a rate limit': async world => { (await world.ramp())[0].fail(429, 60); await settle(); },
  'during the shared wait': async world => {
    for (const request of await world.ramp()) { request.fail(429, 60); await settle(6); }
    assert.equal(world.inFlight(), 0);
    await world.advance(5000);
  },
  'during the recovery request': async world => {
    for (const request of await world.ramp()) { request.fail(429, 60); await settle(6); }
    await world.advance(61_000);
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
  'after the step down': async world => { await stepDown(world); },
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
      const open = world.open();
      let drained = null;
      void world.runner.stop(3000).then(value => { drained = value; });
      await settle(60);
      // A run that only waits ends at once, even if the provider ignores us.
      const waits = ['during the shared wait', 'while an earlier referee request is open'].includes(name);
      assert.equal(drained, hangs && !waits ? null : true);
      await world.advance(3000);
      assert.equal(drained, !hangs || waits);
      assert.equal(world.history().length, 1);
      assert.equal(world.history()[0].status, drained ? 'cancelled' : 'interrupted');
      // Late answers of a run we gave up on change nothing in its record.
      if (hangs) { for (const request of open) request.ok(); await settle(60); }
      assert.equal(world.history().length, 1);
      assert.equal(world.sent.length, before);
      assert.equal(world.strikes(), 0);
      assert.ok((world.results().succeeded ?? 0) >= (succeeded ?? 0));
      assert.equal(world.twice(), 0);
    });
  });
}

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
  return { sent: () => Boolean(mine()), async passes() {
    assert.equal(world.inFlight(), 1, 'alone on the connection');
    mine().ok({ ok: true });
    assert.equal((await done).verified, true);
    await settle();
  } };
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

// --- Our own database fails. ---

test('an error while storing the connection ends the run with that error and blames no photo', async () => {
  for (const method of ['record', 'release', 'startProvider']) await each(LIMITS, {}, async world => {
    const limits = world.repo.aiLimits;
    if (method === 'startProvider') {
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

const failOnce = (limits, method) => {
  const real = limits[method];
  limits[method] = () => { limits[method] = real; throw new Error('made-up disk error'); };
};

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
  for (const request of await world.ramp()) { request.fail(429); await settle(6); }
  await world.advance(31_000);
  const before = world.sent.length;
  world.open()[0].ok(); // the recovery request; then the whole group waits to go
  failOnce(world.repo.aiLimits, 'startProvider');
  await settle(60);
  assert.equal(world.sent.length, before);
  assert.equal(world.runner.isRunning(), false);
  assert.match(world.runner.status().error, /made-up disk error/);
  assert.equal(world.strikes(), 0);
  assert.deepEqual(world.connection(), ready);
}));

test('an error of our own while a single request of a run above 1 is stored ends the run with that error', async () => {
  // The recovery request, as the last photo and with more to come, and a
  // request after the step down.
  for (const photos of [3, 40]) for (const answer of ['ok', 429]) await requestWorld({ limit: 2, photos }, async world => {
    const [first, second] = await world.ramp();
    first.fail(429); await settle(); second.ok(); await settle();
    await world.advance(31_000);
    failOnce(world.repo.aiLimits, 'finish');
    if (answer === 'ok') world.open()[0].ok(); else world.open()[0].fail(answer);
    await settle(60);
    assert.equal(world.runner.isRunning(), false);
    assert.equal(world.runner.status().error, 'made-up disk error');
    assert.deepEqual(world.results(), { succeeded: 2 }, 'no photo is blamed');
    assert.equal(world.connection().held, true, 'closed until the next start, as at 1');
  });
  await each(LIMITS, {}, async world => {
    await stepDown(world);
    world.open()[0].ok(); await settle();
    const { succeeded } = world.results();
    failOnce(world.repo.aiLimits, 'finish');
    world.open()[0].ok(); await settle(60);
    assert.equal(world.runner.status().error, 'made-up disk error');
    assert.deepEqual(world.results(), { succeeded });
  });
});

test('an error of our own while a connection check is stored stops the run as at 1 and blames neither photo nor number', async () => each([2, 4], {}, async world => {
  // A refused photo waits, and the check is next because the wait ran out.
  const open = await world.ramp();
  const check = world.connections.verify('provider:openai_compatible');
  open[0].fail(429); await settle(); await world.advance(31_000);
  for (const request of open.slice(1)) { request.ok(); await settle(8); }
  failOnce(world.repo.aiLimits, 'finish');
  world.open()[0].ok({ ok: true }); await check; await settle(60);
  assert.equal(world.runner.isRunning(), false);
  assert.equal(world.runner.status().error, 'AI request in progress.');
  assert.deepEqual(world.results(), { failed_infra: 1, succeeded: world.limit });
}));

test('an error of our own while a waiting photo is checked for a discard ends the run and blames no photo', async () => each(LIMITS, {}, async world => {
  for (const request of await world.ramp()) { request.fail(429); await settle(6); }
  failOnce(world.repo, 'isAssetDiscarded');
  await world.advance(31_000); await settle(60);
  assert.equal(world.runner.isRunning(), false);
  assert.equal(world.runner.status().error, 'made-up disk error');
  assert.equal(world.strikes(), 0);
  assert.equal(world.connection().held, false);
}));
