// What a run with several requests open tells the pages, the log and the history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { steppedDownNotice, stoppedMessage, waitingHint } from '../../src/enrich/requestLimitText.mjs';
import { createProvider } from '../../src/enrich/providers.mjs';
import { loadConfig } from '../../src/config.mjs';
import { requestWorld, settle } from './requestWorld.mjs';

const NOTICE = limit => `OpenAI-compatible kept refusing requests with ${limit} at once, so the rest of this run went one at a time. `
  + 'Lower “AI requests at once” for OpenAI-compatible in Settings → AI Providers.';
const HINT = 'If this keeps happening, lower “AI requests at once” for OpenAI-compatible.';
const ADVICE = 'If this repeats, lower that number for OpenAI-compatible in Settings → AI Providers.';
const stopped = world => { assert.equal(world.runner.isRunning(), false); return world.runner.status().error; };
const narrow = { refuse: (_request, busy) => busy >= 1 };

test('the texts use the card titles of Settings → AI Providers, for every provider', () => {
  const titles = { local_lmstudio: 'LM Studio', openai_compatible: 'OpenAI-compatible', local_ollama: 'Ollama', cloud_ollama: 'Ollama Cloud',
    cloud_openai: 'OpenAI', openrouter: 'OpenRouter', venice: 'Venice', cloud_anthropic: 'Claude (Anthropic)' };
  assert.deepEqual(Object.keys(titles).sort(), Object.keys(loadConfig({}).providers).sort());
  for (const [name, title] of Object.entries(titles)) {
    const provider = createProvider(name, { apiKey: 'made-up', modelName: 'made-up', baseUrl: 'http://model.test/v1' });
    assert.equal(provider.providerName, name);
    assert.equal(waitingHint(provider.providerName), `If this keeps happening, lower “AI requests at once” for ${title}.`);
    assert.equal(steppedDownNotice(name, 8), `${title} kept refusing requests with 8 at once, so the rest of this run went one at a time. Lower “AI requests at once” for ${title} in Settings → AI Providers.`);
    assert.equal(stoppedMessage(name, 8, { timeout: true }), `A request timed out with 8 AI requests at once. If this repeats, lower that number for ${title} in Settings → AI Providers.`);
  }
});

test('the page gets the number of open requests, and nothing about it with a limit of 1', async () => {
  await requestWorld({ limit: 4, photos: 6 }, async world => {
    const expected = { limit: 4, steppedDown: false, hint: null, notice: null };
    await world.start();
    assert.deepEqual(world.runner.status().aiRequests, { ...expected, open: 1 });
    world.sent[0].ok(); await settle();
    assert.deepEqual(world.runner.status().aiRequests, { ...expected, open: 4 });
    world.runner.cancel(); await settle(60);
    assert.deepEqual(world.runner.status().aiRequests, { ...expected, open: 0 });
  });
  await requestWorld({ limit: 1, photos: 2 }, async world => {
    await world.start();
    assert.equal(Object.hasOwn(world.runner.status(), 'aiRequests'), false);
  });
});

test('the progress of a targeted run counts finished photos, not started ones', async () => requestWorld({ limit: 4, photos: 20 }, async world => {
  await world.start();
  assert.deepEqual(world.runner.status().progress, { position: 0, total: 20 });
  world.sent[0].ok(); await settle();
  for (let i = 0; i < 10; i++) { world.open()[0].ok(); await settle(); }
  world.open()[2].fail(400); await settle();
  assert.deepEqual(world.runner.status().liveCounters, { succeeded: 11, failed: 1 });
  assert.deepEqual(world.runner.status().progress, { position: 12, total: 20 });
  assert.equal(world.runner.status().aiRequests.open, 4);
  await world.finish();
  assert.deepEqual(world.runner.status().progress, { position: 20, total: 20 });
}));

test('while the run waits, the page gets a hint; not while requests are open, and not after the step down', async () => requestWorld({ limit: 2, photos: 40 }, async world => {
  const [first, second] = await world.ramp();
  first.fail(429, 60); await settle();
  assert.equal(world.runner.status().aiConnection.state, 'busy');
  assert.equal(world.runner.status().aiRequests.hint, null);
  second.ok(); await settle();
  assert.equal(world.runner.status().aiConnection.state, 'cooldown');
  assert.equal(world.runner.status().aiRequests.hint, HINT);
  await world.advance(61_000);
  assert.equal(world.runner.status().aiRequests.hint, null);
  for (const request of world.open()) request.ok();
  await settle();
  await world.serve({ ...narrow, until: () => world.runner.status().aiRequests.steppedDown });
  await world.serve({ until: () => world.inFlight() === 1 });
  world.open()[0].ok(); await settle(); // the recovery request
  world.open()[0].fail(429, 60); await settle();
  assert.ok(world.runner.isRunning());
  assert.deepEqual([world.runner.status().aiConnection.state, world.runner.status().aiRequests.hint], ['cooldown', null]);
}));

test('the step down is logged once and stays on the page until the next run starts', async () => requestWorld({ limit: 8, photos: 40 }, async world => {
  await world.start();
  await world.serve({ ...narrow, until: () => world.runner.status().aiRequests.steppedDown });
  assert.ok(world.runner.isRunning(), 'said when it happens, not at the end');
  assert.equal(world.runner.status().aiRequests.notice, NOTICE(8));
  await world.serve(narrow);
  assert.equal(stopped(world), null);
  assert.equal(world.runner.status().aiRequests.notice, NOTICE(8));
  assert.equal(world.log().filter(line => line === NOTICE(8)).length, 1);
  assert.equal(world.history().at(-1).status, 'finished');
  await world.start({ assetIds: ['n1', 'n2'] });
  assert.equal(world.runner.status().aiRequests.notice, null);
}));

test('a stop above 1 names the number and the reason, on the page and in the history', async () => {
  for (const [cause, reason] of [
    [request => request.fail(429, 3600), 'Rate limit reached'],
    [request => request.fail(503, 3600), 'The AI connection failed'],
    [request => request.fail(500), 'The AI connection failed'],
    [request => request.lose(), 'The AI connection failed'],
  ]) await requestWorld({ limit: 8, photos: 40 }, async world => {
    cause((await world.ramp())[0]); await settle();
    for (const request of world.open()) { request.ok(); await settle(8); }
    assert.equal(stopped(world), `${reason} with 8 AI requests at once. ${ADVICE}`);
    assert.equal(world.history().at(-1).error, stopped(world));
    assert.equal(world.runner.status().aiRequests.hint, null, 'the run is over');
    await world.advance(40_000);
    assert.equal(world.runner.status().error, stopped(world), 'it stays');
  });
  await requestWorld({ limit: 8, photos: 40 }, async world => {
    await world.ramp();
    await world.advance(301_000); // the provider's own time limit
    assert.equal(stopped(world), `A request timed out with 8 AI requests at once. ${ADVICE}`);
  });
});

test('the reason is the answer that ended the run, not a short wait before it', async () => requestWorld({ limit: 4, photos: 40 }, async world => {
  const [first, second, ...rest] = await world.ramp();
  first.fail(429, 60); await settle();
  second.lose(); await settle();
  for (const request of rest) { request.ok(); await settle(8); }
  assert.match(stopped(world), /^The AI connection failed with 4 AI requests at once\./);
}));

test('other stops keep their message: a rejected key, one request open at most, and after the step down', async () => {
  await requestWorld({ limit: 4, photos: 40 }, async world => {
    const [first, second, ...rest] = await world.ramp();
    first.fail(429, 3600); await settle(); second.fail(401); await settle();
    for (const request of rest) { request.ok(); await settle(8); }
    assert.equal(stopped(world), 'AI connection paused: check the API key, then verify the connection in Settings → AI Providers.');
  });
  await requestWorld({ limit: 4, photos: 40 }, async world => {
    await world.start();
    world.sent[0].fail(500); await settle();
    assert.equal(stopped(world), 'AI connection is cooling down. Eligible work can try again afterward.');
  });
  await requestWorld({ limit: 4, photos: 40 }, async world => {
    await world.start();
    await world.serve({ ...narrow, until: () => world.runner.status().aiRequests.steppedDown && world.inFlight() === 1 });
    world.open()[0].ok(); await settle();
    world.open()[0].fail(500); await settle();
    assert.equal(stopped(world), 'AI connection is cooling down. Eligible work can try again afterward.');
  });
});

test('the number is not named when a connection check met the problem', async () => requestWorld({ limit: 4, photos: 40 }, async world => {
  await world.ramp();
  const check = world.connections.verify('provider:openai_compatible');
  await settle();
  const mine = () => world.open().find(request => !request.photo);
  for (let i = 0; i < 40 && !mine(); i++) { world.open()[0].ok(); await settle(); }
  mine().fail(429, 3600);
  assert.equal((await check).verified, false);
  await settle();
  assert.equal(stopped(world), 'AI connection is cooling down. Eligible work can try again afterward.');
}));

test('a rejected key with a running wait can be verified after the wait; a different key at once', async () => requestWorld({ limit: 4, photos: 40 }, async world => {
  const target = 'provider:openai_compatible';
  const shown = () => world.connections.describe().find(row => row.target === 'enrich');
  const [first, second, ...rest] = await world.ramp();
  first.fail(429, 3600); await settle(); second.fail(401); await settle();
  for (const request of rest) { request.ok(); await settle(8); }
  const retryAt = Date.now() + 3600_000;
  assert.deepEqual([shown().state, shown().reason, shown().canVerify, shown().retryAt], ['paused', 'auth', false, retryAt]);
  const before = world.sent.length;
  assert.equal((await world.connections.verify(target)).verified, false);
  assert.equal(world.sent.length, before, 'nothing is sent during the wait');
  // A different key is another connection.
  const { apiKey } = world.config.providers.openai_compatible;
  world.config.providers.openai_compatible.apiKey = 'another-made-up-key';
  assert.equal(shown().canVerify, true);
  world.config.providers.openai_compatible.apiKey = apiKey;
  await world.advance(3600_000);
  assert.equal(shown().canVerify, true);
  assert.equal(Object.hasOwn(shown(), 'retryAt'), false);
  const check = world.connections.verify(target);
  await settle();
  assert.equal(world.sent.length, before + 1);
  world.sent.at(-1).ok({ ok: true });
  assert.equal((await check).verified, true);
  assert.equal(world.connection().state, 'ready');
}));

test('a connection that only waits can be verified as before', async () => requestWorld({ limit: 1, photos: 2 }, async world => {
  const shown = () => world.connections.describe().find(row => row.target === 'enrich');
  await world.start();
  world.sent[0].fail(500); await settle();
  assert.equal(shown().canVerify, false);
  await world.advance(31_000);
  assert.equal(shown().state, 'recovery-ready');
  assert.equal(shown().canVerify, true);
}));

test('the run list names the number only for a run above 1; a change in Settings waits for the next run', async () => requestWorld({ limit: 4, photos: 8 }, async world => {
  await world.ramp();
  world.config.providers.openai_compatible.requestLimit = 1;
  await settle();
  assert.equal(world.inFlight(), 4);
  await world.finish();
  await world.start({ assetIds: ['n1', 'n2', 'n3'] });
  world.open()[0].ok(); await settle();
  assert.equal(world.inFlight(), 1);
  await world.finish();
  assert.deepEqual(world.repo.listJobRuns().map(run => run.requestLimit), [undefined, 4]);
}));
