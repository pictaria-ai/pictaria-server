import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as turn } from 'node:timers/promises';
import { Repository } from '../../src/enrich/repository.mjs';
import { RefereeService } from '../../src/enrich/refereeService.mjs';
import { EnrichJobRunner } from '../../src/enrich/jobRunner.mjs';
import { EnrichScheduler } from '../../src/enrich/scheduler.mjs';
import { analyzeWithValidationRetry, PROVIDER_RETRY_AFTER_CAP_MS } from '../../src/enrich/runner.mjs';
import { AiRequestScheduler } from '../../src/ai/scheduler.mjs';
import { AiConnections } from '../../src/ai/connections.mjs';
import { aiBackendKey, AI_RECOVERY_COOLDOWN_MS } from '../../src/ai/providerLimits.mjs';
import { ProviderRequestError } from '../../src/enrich/providers.mjs';
import { loadV1Taxonomy, sampleOutput } from '../enrich/helpers.mjs';

const taxonomy = loadV1Taxonomy();
const providerOptions = { modelName: 'test-model', baseUrl: 'http://model.test:8000/v1', apiKey: 'synthetic-secret' };
const immich = { getAsset: async id => ({ id, originalPath: `${id}.jpg` }),
  getAssetThumbnail: async () => ({ data: Buffer.from('synthetic'), contentType: 'image/jpeg' }) };
const answer = output => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content: JSON.stringify(output) } }] }) });
const rejected = (status, retryAfter = null) => ({ ok: false, status, headers: new Headers(retryAfter ? { 'Retry-After': retryAfter } : {}),
  text: async () => 'synthetic rejection' });
async function fixture(work) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-ai-protection-'));
  const repo = new Repository(join(dir, 'enrichment.sqlite')); repo.initSchema();
  let now = 100_000;
  const limits = repo.aiLimits; limits.now = () => now;
  const scheduler = new AiRequestScheduler({ now: () => now });
  const config = { promptsDir: fileURLToPath(new URL('../../prompts', import.meta.url)), promptVersion: 'v1', promptOverrides: {},
    defaultProvider: 'local_lmstudio', imageSource: 'preview', maxFailuresPerAsset: 2,
    enrichEnabled: true, curateBurstGrouping: true,
    providers: { local_lmstudio: { ...providerOptions, fetchImpl: async () => answer(sampleOutput()) } } };
  const connections = new AiConnections({ limits, scheduler, getConfig: () => config });
  const runner = (overrides = {}) => new EnrichJobRunner({ repo, immich, taxonomy, config, aiScheduler: scheduler, aiConnections: connections, ...overrides });
  try { await work({ repo, limits, scheduler, config, connections, runner, tick: ms => { now += ms; }, time: () => now }); }
  finally { await connections.stop(20); await scheduler.stop(20); repo.close(); rmSync(dir, { recursive: true, force: true }); }
}
test('Claude refusal and truncation charge only the bounded photo allowance and leave the connection ready', async () => {
  for (const stop_reason of ['refusal', 'max_tokens']) await fixture(async f => {
    let calls = 0;
    f.config.defaultProvider = 'cloud_anthropic';
    f.config.providers.cloud_anthropic = { apiKey: 'synthetic-credential', modelName: 'claude-haiku-5-5', fetchImpl: async () => {
      calls++; return Response.json({ stop_reason, content: [{ type: 'text', text: JSON.stringify(sampleOutput()) }] });
    } };
    for (let i = 0; i < 3; i++) { const run = f.runner(); run.start({ assetIds: ['declined'] }); await run.runPromise; }
    assert.equal(calls, 2);
    assert.equal(f.repo.db.prepare("SELECT COUNT(*) n FROM processing_runs WHERE status='failed'").get().n, 2);
    const records = f.repo.db.prepare('SELECT status,error FROM processing_runs').all();
    assert.equal(records.length, 2);
    assert.ok(records.every(row => row.status === 'failed'));
    assert.match(records[0].error, stop_reason === 'refusal' ? /declined.*refusal/ : /truncated/);
    assert.equal(f.connections.status(f.connections.provider('enrich')).state, 'ready');
    assert.doesNotMatch(JSON.stringify(records), /synthetic-credential/);
  });
});

test('Claude configuration faults pause the saved connection without charging photos or retrying spend caps', async () => {
  for (const [status, error] of [
    [400, { type: 'invalid_request_error', message: 'This API key is not scoped to a workspace.' }],
    [402, { type: 'billing_error', message: 'Billing required' }],
    [404, { type: 'not_found_error', message: 'Unknown model' }],
    [429, { type: 'rate_limit_error', details: { error_code: 'enforced_spend_limit_reached' } }],
  ]) await fixture(async f => {
    let calls = 0;
    f.config.defaultProvider = 'cloud_anthropic';
    f.config.providers.cloud_anthropic = { apiKey: 'synthetic-credential', modelName: 'claude-haiku-5-5', fetchImpl: async () => {
      calls++; return Response.json({ error }, { status });
    } };
    const run = f.runner(); run.start({ assetIds: ['first', 'untouched'] }); await run.runPromise;
    assert.equal(calls, 1);
    assert.equal(f.repo.db.prepare("SELECT COUNT(*) n FROM processing_runs WHERE status='failed'").get().n, 0);
    assert.equal(f.repo.db.prepare('SELECT status FROM processing_runs').get().status, 'failed_infra');
    assert.equal(f.connections.status(f.connections.provider('enrich')).reason, 'configuration');
    assert.equal(f.connections.describe()[0].state, 'paused');
    assert.doesNotMatch(JSON.stringify(f.connections.describe()), /synthetic-credential/);
    if (status === 400) {
      const checked = await f.connections.verify('enrich');
      assert.equal(checked.verified, false);
      assert.match(checked.message, /workspace-scoped Claude Console API key/);
      assert.doesNotMatch(JSON.stringify(checked), /synthetic-credential/);
    }
  });
});

test('a Claude image-specific 400 leaves the connection ready, processes the next photo and exhausts only its own allowance', async () => fixture(async f => {
  const seen = [];
  f.config.defaultProvider = 'cloud_anthropic';
  f.config.providers.cloud_anthropic = { apiKey: 'synthetic-credential', modelName: 'claude-haiku-5-5', fetchImpl: async (_url, options) => {
    const sent = JSON.parse(options.body).messages[0].content[0].source.data;
    const id = Buffer.from(sent, 'base64').toString(); seen.push(id);
    return id === 'panorama' ? Response.json({ error: { type: 'invalid_request_error',
      message: 'messages.0.content.0.image.source: image dimensions exceed 8000 pixels' } }, { status: 400 })
      : Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(sampleOutput()) }] });
  } };
  const photoClient = { ...immich, getAssetThumbnail: async id => ({ data: Buffer.from(id), contentType: 'image/jpeg' }) };
  for (let i = 0; i < 3; i++) {
    const run = f.runner({ immich: photoClient }); run.start({ assetIds: ['panorama', 'ordinary'] }); await run.runPromise;
    assert.equal(run.status().error, null);
    assert.equal(f.connections.status(f.connections.provider('enrich')).state, 'ready');
  }
  assert.deepEqual(seen, ['panorama', 'ordinary', 'panorama']);
  assert.equal(f.repo.db.prepare("SELECT COUNT(*) n FROM processing_runs WHERE status='failed'").get().n, 2);
  assert.equal(f.repo.db.prepare("SELECT COUNT(*) n FROM processing_runs WHERE status='failed_infra'").get().n, 0);
  assert.equal(f.repo.hasAnySuccessfulRun('ordinary'), true);
}));

test('first authentication failure stops Enrich, preserves the queue and blocks affected Curate without charging it', async () => fixture(async f => {
  let calls = 0, finished = 0;
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return rejected(401); };
  const runner = f.runner();
  runner.start({ assetIds: Array.from({ length: 50 }, (_, i) => `p${i}`), onFinished: () => { finished++; } });
  await runner.runPromise;
  assert.equal(calls, 1); assert.equal(finished, 0);
  assert.match(runner.status().error, /API key/);
  assert.equal(runner.status().aiConnection.state, 'paused');
  assert.equal(f.repo.db.prepare('SELECT COUNT(*) n FROM processing_runs').get().n, 1);
  assert.equal(f.repo.db.prepare('SELECT status FROM processing_runs').get().status, 'failed_infra');
  const p = f.connections.provider('curate');
  assert.equal(f.connections.status(p).state, 'paused');
  const again = f.runner(); again.start({ assetIds: ['new'] }); await again.runPromise;
  assert.equal(calls, 1); assert.equal(again.status().liveCounters.failed, 0);
  assert.equal(f.repo.db.prepare('SELECT COUNT(*) n FROM processing_runs').get().n, 1);
  assert.doesNotMatch(JSON.stringify(f.connections.describe()), /synthetic-secret|model\.test/);
  const independent = { ...p, baseUrl: 'http://independent.test:8000/v1' };
  assert.deepEqual(await f.connections.run(independent, async () => ({ ok: true })), { ok: true });
}));

test('Enrich overload waits once, then stops for a longer cooldown without waiting or probing again', async () => fixture(async f => {
  let calls = 0, waited = 0;
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return rejected(429, '65'); };
  const p = f.connections.provider('enrich'), session = f.scheduler.session(p, 'enrich');
  try {
    await assert.rejects(analyzeWithValidationRetry(p, { data: Buffer.from('test'), mimeType: 'image/jpeg' }, {
      taxonomy, systemPrompt: 'system', userPrompt: 'user', jsonSchema: {}, aiSession: session, aiConnections: f.connections,
      retrySleep: async ms => { waited += ms; f.tick(ms); },
    }), { status: 429 });
  } finally { session.close(); }
  assert.equal(calls, 2); assert.equal(waited, 65_000);
  assert.deepEqual(f.connections.status(p), { state: 'cooldown', reason: 'unavailable', retryAt: f.time() + AI_RECOVERY_COOLDOWN_MS });
  await assert.rejects(f.connections.run(p, () => assert.fail('cooldown request')), { code: 'ai_connection_paused' });
  f.tick(AI_RECOVERY_COOLDOWN_MS);
  for (let i = 0; i < 20; i++) assert.equal(f.connections.describe()[0].state, 'recovery-ready');
  assert.equal(calls, 2);
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return answer(sampleOutput()); };
  const runner = f.runner(); runner.start({ assetIds: ['new'] }); await runner.runPromise;
  assert.equal(runner.status().error, null); assert.equal(calls, 3);
  assert.equal(f.connections.status(p).state, 'ready');
}));

test('a failed scheduled recovery stops once; only the next daily run resumes healthy Enrich', async () => fixture(async f => {
  let calls = 0;
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return rejected(503); };
  const p = f.connections.provider('enrich');
  await assert.rejects(f.connections.run(p, () => p.analyzeImage({ data: Buffer.from('test'), mimeType: 'image/jpeg' },
    { systemPrompt: 'system', userPrompt: 'user', jsonSchema: {} })), { status: 503 });
  f.tick(30_000);
  f.config.enrichSchedule = { enabled: true, time: '00:00', timeZone: 'UTC', photoBudget: 4 };
  const runner = f.runner({ immich: { ...immich,
    listImageAssets: async () => Array.from({ length: 4 }, (_, i) => ({ id: `daily-${i}`, originalPath: `${i}.jpg` })) } });
  const daily = new EnrichScheduler({ runner, repo: f.repo, config: f.config, log: () => {} });
  const today = new Date();
  assert.equal(daily.tick(today), true); await runner.runPromise;
  assert.match(runner.status().error, /cooling down/);
  assert.equal(calls, 2, 'a run starting as recovery must not wait fifteen minutes and retry');
  assert.equal(f.repo.db.prepare('SELECT COUNT(*) n FROM processing_runs').get().n, 1);
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return answer(sampleOutput()); };
  f.tick(AI_RECOVERY_COOLDOWN_MS);
  assert.equal(daily.tick(today), false, 'cooldown expiry does not restart today’s stopped run');
  assert.equal(calls, 2);
  f.tick(24 * 60 * 60_000);
  assert.equal(daily.tick(new Date(today.getTime() + 24 * 60 * 60_000)), true); await runner.runPromise;
  assert.equal(runner.status().error, null);
  assert.equal(runner.status().counters.succeeded, 4);
  assert.equal(calls, 6);
  assert.equal(f.connections.status(p).state, 'ready');
  daily.stop();
}));

test('shared Enrich only waits in-run through five minutes, preserving longer provider deadlines', async () => {
  for (const delay of [PROVIDER_RETRY_AFTER_CAP_MS, PROVIDER_RETRY_AFTER_CAP_MS + 1000, 24 * 60 * 60_000]) {
    await fixture(async f => {
      let calls = 0, waited = 0;
      f.config.providers.local_lmstudio.fetchImpl = async () => ++calls === 1 ? rejected(429, String(delay / 1000)) : answer(sampleOutput());
      const p = f.connections.provider('enrich'), session = f.scheduler.session(p, 'enrich');
      const retryAt = f.time() + delay;
      try {
        const result = analyzeWithValidationRetry(p, { data: Buffer.from('test'), mimeType: 'image/jpeg' }, {
          taxonomy, systemPrompt: 'system', userPrompt: 'user', jsonSchema: {}, aiSession: session, aiConnections: f.connections,
          retrySleep: async ms => { waited += ms; f.tick(ms); },
        });
        if (delay <= PROVIDER_RETRY_AFTER_CAP_MS) {
          await result; assert.equal(calls, 2); assert.equal(waited, delay);
          assert.equal(f.connections.status(p).state, 'ready');
        } else {
          await assert.rejects(result, { status: 429 });
          assert.equal(calls, 1); assert.equal(waited, 0);
          assert.deepEqual(f.connections.status(p), { state: 'cooldown', reason: 'unavailable', retryAt });
        }
      } finally { session.close(); }
    });
  }
});

test('a day-long provider wait stops Enrich promptly, retains its queue and blocks requests until the full deadline', { timeout: 5000 }, async () => fixture(async f => {
  const day = 24 * 60 * 60_000;
  let calls = 0, finished = 0;
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return rejected(429, String(day / 1000)); };
  const runner = f.runner();
  runner.start({ assetIds: ['first', 'untouched'], onFinished: () => { finished++; } }); await runner.runPromise;
  assert.equal(runner.isRunning(), false); assert.match(runner.status().error, /cooling down/);
  assert.equal(calls, 1); assert.equal(finished, 0);
  assert.equal(f.repo.db.prepare('SELECT COUNT(*) n FROM processing_runs').get().n, 1);
  assert.equal(f.repo.db.prepare('SELECT status FROM processing_runs').get().status, 'failed_infra');
  f.tick(day - 1);
  const blocked = f.runner(); blocked.start({ assetIds: ['first', 'untouched'] }); await blocked.runPromise;
  assert.equal(calls, 1); assert.equal(blocked.status().liveCounters.failed, 0);
  f.tick(1);
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return answer(sampleOutput()); };
  const resumed = f.runner(); resumed.start({ assetIds: ['first', 'untouched'], onFinished: () => { finished++; } }); await resumed.runPromise;
  assert.equal(resumed.status().error, null); assert.equal(resumed.status().counters.succeeded, 2);
  assert.equal(calls, 3); assert.equal(finished, 1);
}));

test('Cancel and graceful shutdown during Enrich recovery allow later work after the longer cooldown', { timeout: 5000 }, async () => {
  for (const action of ['cancel', 'stop']) await fixture(async f => {
    const p = f.connections.provider('enrich'), key = aiBackendKey(p);
    f.limits.finish(f.limits.startProvider(key), new ProviderRequestError('temporary', { status: 503 }));
    f.tick(30_000);
    const started = Promise.withResolvers(); let calls = 0, finished = 0;
    f.config.providers.local_lmstudio.fetchImpl = async (_url, { signal }) => {
      calls++;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        started.resolve();
      });
    };
    const runner = f.runner(); runner.start({ assetIds: ['first', 'untouched'], onFinished: () => { finished++; } });
    await started.promise; await runner[action](); await runner.runPromise;
    assert.equal(runner.isRunning(), false); assert.equal(calls, 1); assert.equal(finished, 0);
    assert.deepEqual(f.connections.status(p), { state: 'cooldown', reason: 'interrupted', retryAt: f.time() + AI_RECOVERY_COOLDOWN_MS });
    f.tick(AI_RECOVERY_COOLDOWN_MS - 1);
    await assert.rejects(f.connections.run(p, () => assert.fail('early recovery')), { code: 'ai_connection_paused' });
    f.tick(1);
    f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return answer(sampleOutput()); };
    const next = f.runner(); next.start({ assetIds: ['first', 'untouched'] }); await next.runPromise;
    assert.equal(next.status().error, null); assert.equal(calls, 3);
  });
});

test('verification is one scheduled synthetic-image call, shared across Enrich and the referee', async () => fixture(async f => {
  const p = f.connections.provider('enrich');
  const ticket = f.limits.startProvider(aiBackendKey(p));
  f.limits.finish(ticket, new ProviderRequestError('unauthorized', { status: 401 }));
  const calls = [];
  f.config.providers.local_lmstudio.fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body); calls.push(body);
    return answer({ ok: true });
  };
  assert.ok(f.connections.describe().every(row => row.state === 'paused' && row.canVerify));
  assert.equal((await f.connections.verify('enrich')).verified, true);
  assert.equal(calls.length, 1);
  const images = calls[0].messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(c => c.type === 'image_url');
  assert.equal(images.length, 1); assert.match(images[0].image_url.url, /^data:image\/png;base64,/);
  assert.ok(f.connections.describe().every(row => row.state === 'ready'));
  assert.equal(f.repo.db.prepare('SELECT COUNT(*) n FROM processing_runs').get().n, 0);
}));

test('queued verification is cancelled on saved model changes and cannot bypass a live owner', async () => fixture(async f => {
  const gate = Promise.withResolvers(), started = Promise.withResolvers(); let calls = 0;
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return answer({ ok: true }); };
  const p = f.connections.provider('enrich'), session = f.scheduler.session(p, 'enrich');
  const held = session.run(() => f.connections.run(p, async () => { started.resolve(); await gate.promise; }));
  await started.promise;
  const check = f.connections.verify('enrich'); await turn();
  assert.equal(f.limits.startProvider(aiBackendKey(p), { verification: true }).state, 'provider-busy');
  assert.equal((await f.connections.verify('curate')).verified, false);
  f.config.providers.local_lmstudio.modelName = 'changed-model'; f.scheduler.refresh();
  assert.equal((await check).verified, false); assert.equal(calls, 0);
  gate.resolve(); await held; session.close();
}));

test('a temporary verification failure cools down and status reads never send a request', async () => fixture(async f => {
  let calls = 0;
  f.config.providers.local_lmstudio.fetchImpl = async () => { calls++; return rejected(503); };
  const result = await f.connections.verify('curate');
  assert.equal(result.verified, false); assert.match(result.message, /cooling down/);
  f.tick(AI_RECOVERY_COOLDOWN_MS - 1);
  assert.equal(f.connections.describe()[0].state, 'cooldown');
  f.tick(1);
  for (let i = 0; i < 20; i++) assert.equal(f.connections.describe()[0].state, 'recovery-ready');
  assert.equal(calls, 1);
}));

test('a temporary verification failure cannot automatically reopen an authentication or configuration pause', async () => fixture(async f => {
  const p = f.connections.provider('enrich'), key = aiBackendKey(p);
  f.config.providers.local_lmstudio.fetchImpl = async () => rejected(503);
  for (const [status, reason] of [[401, 'auth'], [404, 'configuration']]) {
    f.limits.finish(f.limits.startProvider(key, { verification: true }), new ProviderRequestError('rejected', { status }));
    assert.equal((await f.connections.verify('enrich')).verified, false);
    f.tick(24 * 60 * 60_000);
    assert.deepEqual(f.connections.status(p), { state: 'paused', reason });
    await assert.rejects(f.connections.run(p, () => assert.fail('unverified connection')), { code: 'ai_connection_paused' });
  }
}));

test('missing saved provider settings have a neutral unconfigured status', async () => fixture(async f => {
  f.config.providers.local_lmstudio.modelName = '';
  for (const row of f.connections.describe()) {
    assert.equal(row.state, 'not-configured'); assert.equal(row.canVerify, false);
    assert.match(row.message, /^Not configured\./);
  }
  assert.equal(f.runner().status().aiConnection.state, 'not-configured');
  assert.match(f.runner().status().aiConnection.message, /^Not configured\./);
}));

test('ordinary content rejections and malformed model answers do not pause the shared connection', async () => fixture(async f => {
  for (const response of [rejected(400), answer('not an enrichment object'),
    { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'private broken json' } }] }) }]) {
    f.config.providers.local_lmstudio.fetchImpl = async () => response;
    const p = f.connections.provider('enrich');
    try { await f.connections.run(p, () => p.analyzeImage({ data: Buffer.from('test'), mimeType: 'image/jpeg' },
      { systemPrompt: 'system', userPrompt: 'user', jsonSchema: {} })); }
    catch (error) { assert.doesNotMatch(error.message, /private broken json/); }
    assert.equal(f.connections.status(p).state, 'ready');
  }
}));

test('shared protected Enrich still yields its ten-call turn to queued Curate', async () => fixture(async f => {
  const started = Promise.withResolvers(), gate = Promise.withResolvers(), order = [];
  f.config.providers.local_lmstudio.fetchImpl = async () => {
    order.push('enrich');
    if (order.length === 1) { started.resolve(); await gate.promise; }
    return answer(sampleOutput());
  };
  const runner = f.runner(); runner.start({ assetIds: Array.from({ length: 11 }, (_, i) => `p${i}`) });
  await started.promise;
  const provider = f.connections.provider('curate');
  const session = f.scheduler.session(provider, 'curate');
  const check = session.run(() => f.connections.run(provider, async () => { order.push('curate'); }));
  await turn(); gate.resolve();
  await check;
  session.close();
  await runner.runPromise;
  assert.equal(runner.status().error, null);
  assert.deepEqual(order, [...Array(10).fill('enrich'), 'curate', 'enrich']);
}));

test('a recovered stale completion cannot clear a newer failure', async () => fixture(async f => {
  const key = aiBackendKey(f.connections.provider('enrich'));
  const old = f.limits.startProvider(key);
  f.limits.recoverInterrupted(); f.tick(30_000);
  const recovery = f.limits.startProvider(key);
  f.limits.finish(recovery, new ProviderRequestError('unavailable', { status: 503 }));
  assert.equal(f.limits.finish(old), false);
  assert.deepEqual(f.limits.providerStatus(key), { state: 'cooldown', reason: 'unavailable', retryAt: f.time() + AI_RECOVERY_COOLDOWN_MS });
}));

test('a nondefault per-run provider has its own saved verification target', async () => fixture(async f => {
  let calls = 0;
  f.config.providers.openai_compatible = { baseUrl: 'http://other.test/v1', modelName: 'other', apiKey: 'other-secret',
    fetchImpl: async () => { calls++; return answer({ ok: true }); } };
  const p = f.connections.provider('provider:openai_compatible');
  f.limits.finish(f.limits.startProvider(aiBackendKey(p)), new ProviderRequestError('denied', { status: 403 }));
  assert.equal(f.connections.describe().find(row => row.target === 'provider:openai_compatible').state, 'paused');
  assert.equal(f.connections.describe()[0].state, 'ready');
  assert.equal((await f.connections.verify('provider:openai_compatible')).verified, true);
  assert.equal(f.config.defaultProvider, 'local_lmstudio'); assert.equal(calls, 1);
  await assert.rejects(f.connections.verify('provider:unconfigured'), /Unknown AI connection/);
}));

test('an explicit rejected or malformed verification does not clear an authentication pause', async () => fixture(async f => {
  for (const response of [rejected(400), answer({ unexpected: true })]) {
    const p = f.connections.provider('enrich');
    f.limits.finish(f.limits.startProvider(aiBackendKey(p), { verification: true }), new ProviderRequestError('denied', { status: 401 }));
    f.config.providers.local_lmstudio.fetchImpl = async () => response;
    assert.equal((await f.connections.verify('enrich')).verified, false);
    assert.deepEqual(f.connections.status(p), { state: 'paused', reason: 'configuration' });
  }
}));


test('legacy referee polling honors the same provider pause and makes no downloads or paid calls', async () => fixture(async f => {
  const p = f.connections.provider('curate');
  f.limits.finish(f.limits.startProvider(aiBackendKey(p)), new ProviderRequestError('denied', { status: 401 }));
  f.config.curateRefereeEnabled = true;
  const referee = new RefereeService({ repo: f.repo, immich: { getAssetThumbnail: () => assert.fail('download while paused') },
    review: {}, enrichRunner: { isRunning: () => false }, config: f.config, aiScheduler: f.scheduler, aiConnections: f.connections });
  referee.pendingGroups = () => { assert.fail('should stop before selecting groups'); };
  for (let i = 0; i < 4; i++) await referee.tick();
  assert.equal(referee.connectionStatus().state, 'paused');
  assert.equal(referee._lastError, null, 'blocked polling does not accumulate repeated errors');
}));

test('provider maintenance retains pauses, cooldowns and in-flight requests across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-pause-'));
  const path = join(dir, 'enrichment.sqlite');
  let repo = new Repository(path);
  t.after(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  repo.initSchema();
  const [ready, paused, cooling, busy] = ['a', 'b', 'c', 'd'].map(key => key.repeat(64));
  repo.aiLimits.now = () => 100;
  repo.aiLimits.finish(repo.aiLimits.startProvider(ready));
  repo.aiLimits.finish(repo.aiLimits.startProvider(paused), new ProviderRequestError('auth', { status: 401 }));
  repo.aiLimits.finish(repo.aiLimits.startProvider(cooling),
    new ProviderRequestError('overload', { status: 503, retryAfterMs: 3_600_000 }));
  repo.aiLimits.startProvider(busy);
  repo.close();
  repo = new Repository(path);
  repo.initSchema();
  const limits = repo.aiLimits;
  limits.now = () => 2_000_000;
  limits.prune();
  assert.equal(repo.db.prepare('SELECT count(*) n FROM curate_ai_backends').get().n, 3);
  assert.equal(limits.providerStatus(paused).state, 'paused');
  assert.equal(limits.providerStatus(cooling).state, 'cooldown');
  assert.equal(limits.providerStatus(busy).state, 'busy');
  limits.recoverInterrupted();
  assert.equal(limits.providerStatus(busy).state, 'cooldown');
  assert.equal(limits.providerStatus(paused).state, 'paused');
  assert.equal(limits.startProvider(cooling, { verification: true }).state, 'provider-cooldown');
  const verify = limits.startProvider(paused, { verification: true });
  assert.equal(verify.state, 'started');
  limits.finish(verify);
  assert.equal(limits.providerStatus(paused).state, 'ready');
});
