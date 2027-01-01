import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aiBackendKey } from '../../src/ai/providerLimits.mjs';
import { ProviderRequestError } from '../../src/enrich/providers.mjs';
import { Repository } from '../../src/enrich/repository.mjs';

const key = 'a'.repeat(64);
const cooldown = 15 * 60_000;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'provider-limits-'));
  let now = 1_000_000;
  let repo;
  t.after(() => { repo?.close(); rmSync(dir, { recursive: true, force: true }); });
  function open() {
    repo = new Repository(join(dir, 'enrichment.sqlite'));
    repo.initSchema();
    repo.aiLimits.now = () => now;
  }
  open();
  return {
    get limits() { return repo.aiLimits; },
    get now() { return now; },
    tick(ms) { now += ms; },
    legacyPause(reason) {
      repo.db.prepare("INSERT INTO curate_ai_backends VALUES(?,'paused',?,NULL,NULL,0,?)").run(key, reason, now);
    },
    restart() {
      repo.close();
      open();
      repo.aiLimits.recoverInterrupted();
    },
  };
}

test('models share a pause only with the same normalized endpoint and credential', () => {
  const p = { providerName: 'venice', baseUrl: 'https://provider.test/v1/', apiKey: 'synthetic', modelName: 'one' };
  assert.equal(aiBackendKey(p), aiBackendKey({ ...p, baseUrl: 'https://provider.test/v1', modelName: 'two' }));
  assert.notEqual(aiBackendKey(p), aiBackendKey({ ...p, apiKey: 'replacement' }));
  assert.notEqual(aiBackendKey(p), aiBackendKey({ ...p, baseUrl: 'https://other.test/v1' }));
  assert.match(aiBackendKey({ providerName: 'cloud_openai', apiKey: 'synthetic' }), /^[a-f0-9]{64}$/);
  assert.throws(() => aiBackendKey({ providerName: 'unknown' }), /endpoint/);
});

test('an unexpected adapter fault pauses ordinary work until the configuration is verified', t => {
  const f = fixture(t);
  f.limits.finish(f.limits.startProvider(key), new Error('adapter fault'));
  assert.deepEqual(f.limits.providerStatus(key), { state: 'paused', reason: 'configuration' });
  assert.equal(f.limits.startProvider(key).state, 'provider-paused');
  assert.equal(f.limits.finish(f.limits.startProvider(key, { verification: true })), true);
  assert.equal(f.limits.providerStatus(key).state, 'ready');
});

// Every kind of answer, for an ordinary request, a recovery request and an
// explicit verification that crosses a rejected key.
const problem = (options, message = 'made-up failure') => new ProviderRequestError(message, options);
const answers = {
  success: [null, 'ready', 'ready', 'ready'],
  'rejected key 401': [problem({ status: 401 }), 'paused/auth', 'paused/auth', 'paused/auth'],
  'rejected key 403': [problem({ status: 403 }), 'paused/auth', 'paused/auth', 'paused/auth'],
  'wrong address 404': [problem({ status: 404 }), 'paused/configuration', 'paused/configuration', 'paused/configuration'],
  'wrong method 405': [problem({ status: 405 }), 'paused/configuration', 'paused/configuration', 'paused/configuration'],
  'configuration reason': [problem({ status: 400, connectionReason: 'configuration' }), 'paused/configuration', 'paused/configuration', 'paused/configuration'],
  'unreadable answer': [problem({ status: 200, invalidResponse: true }), 'ready', 'ready', 'ready'],
  'photo refused 400': [problem({ status: 400 }), 'ready', 'ready', 'ready'],
  cancelled: [problem({ cancelled: true }), 'ready', 'cooldown/interrupted/900000', 'paused/auth'],
  'rate limit 429': [problem({ status: 429 }), 'cooldown/unavailable/30000', 'cooldown/unavailable/900000', 'paused/auth'],
  '429 asking for 60 s': [problem({ status: 429, retryAfterMs: 60_000 }), 'cooldown/unavailable/60000', 'cooldown/unavailable/900000', 'paused/auth'],
  '503 asking for 1 h': [problem({ status: 503, retryAfterMs: 3_600_000 }), 'cooldown/unavailable/3600000', 'cooldown/unavailable/3600000', 'paused/auth'],
  'server error 500': [problem({ status: 500 }), 'cooldown/unavailable/30000', 'cooldown/unavailable/900000', 'paused/auth'],
  timeout: [problem({ timeout: true }), 'cooldown/unavailable/30000', 'cooldown/unavailable/900000', 'paused/auth'],
  'impossible deadline': [problem({ status: 429, retryAfterMs: Number.MAX_SAFE_INTEGER }), 'paused/configuration', 'paused/configuration', 'paused/auth'],
  'unknown fault': [new Error('adapter fault'), 'paused/configuration', 'paused/configuration', 'paused/configuration'],
};
const describe = (status, now) => [status.state, status.reason, status.retryAt && status.retryAt - now].filter(Boolean).join('/');

for (const [name, [error, ordinary, recovery, verification]] of Object.entries(answers)) {
  test(`one answer decides the connection state: ${name}`, t => {
    const finish = (prepare, options) => {
      const f = fixture(t);
      prepare(f);
      assert.equal(f.limits.finish(f.limits.startProvider(key, options), error), true);
      return describe(f.limits.providerStatus(key), f.now);
    };
    assert.equal(finish(() => {}), ordinary, 'ordinary request');
    assert.equal(finish(f => { f.limits.finish(f.limits.startProvider(key), problem({ status: 500 })); f.tick(30_000); }), recovery, 'recovery request');
    assert.equal(finish(f => f.limits.finish(f.limits.startProvider(key), problem({ status: 401 })), { verification: true }), verification, 'verification');
  });
}

for (const interruption of ['cancellation', 'crash']) {
  test(`verification ${interruption} preserves the original pause across restart`, t => {
    for (const [reason, status] of [['interrupted', null], ['auth', 401], ['configuration', 404]]) {
      const f = fixture(t);
      if (status === null) f.legacyPause(reason);
      else f.limits.finish(f.limits.startProvider(key), new ProviderRequestError('rejected', { status }));
      const check = f.limits.startProvider(key, { verification: true });
      assert.equal(check.state, 'started');
      if (interruption === 'cancellation') {
        f.limits.finish(check, new ProviderRequestError('cancelled', { cancelled: true }));
        assert.deepEqual(f.limits.providerStatus(key), { state: 'paused', reason });
      }
      f.restart();
      f.tick(24 * 60 * 60_000);
      assert.deepEqual(f.limits.providerStatus(key), { state: 'paused', reason });
      assert.equal(f.limits.startProvider(key).state, 'provider-paused');
      assert.equal(f.limits.finish(f.limits.startProvider(key, { verification: true })), true);
      assert.equal(f.limits.providerStatus(key).state, 'ready');
    }
  });
}

test('a crash during recovery starts a 15-minute cooldown that survives another restart', t => {
  const f = fixture(t);
  f.limits.startProvider(key);
  f.restart();
  assert.deepEqual(f.limits.providerStatus(key), { state: 'cooldown', reason: 'interrupted', retryAt: f.now + 30_000 });
  f.tick(30_000);
  const recovery = f.limits.startProvider(key);
  assert.equal(recovery.state, 'started');
  f.restart();
  const expected = { state: 'cooldown', reason: 'interrupted', retryAt: f.now + cooldown };
  assert.deepEqual(f.limits.providerStatus(key), expected);
  f.tick(cooldown - 1);
  f.restart();
  assert.equal(f.limits.finish(recovery), false);
  assert.deepEqual(f.limits.providerStatus(key), expected);
  assert.equal(f.limits.startProvider(key).state, 'provider-cooldown');
  f.tick(1);
  assert.equal(f.limits.startProvider(key).state, 'started');
});

test('legacy unavailable pauses count down from the recorded failure time', t => {
  const f = fixture(t);
  f.legacyPause('unavailable');
  const retryAt = f.now + cooldown;
  f.tick(60_000);
  f.restart();
  assert.deepEqual(f.limits.providerStatus(key), { state: 'cooldown', reason: 'unavailable', retryAt });
  f.tick(retryAt - f.now);
  assert.equal(f.limits.providerStatus(key).state, 'recovery-ready');
  f.limits.finish(f.limits.startProvider(key), new ProviderRequestError('timeout', { timeout: true }));
  assert.equal(f.limits.providerStatus(key).retryAt, f.now + cooldown);
});

// One ticket for several open requests: record() while it is out, release() once.
const held = f => { const ticket = f.limits.startProvider(key); return { ticket, store: error => f.limits.record(ticket, error) }; };

test('record() judges an answer as finish() does, and keeps the ticket out', t => {
  for (const [name, [error, ordinary]] of Object.entries(answers)) {
    if (!error) continue;
    const f = fixture(t), { ticket, store } = held(f), { own, stored } = store(error);
    assert.equal(describe(own, f.now), ordinary, name);
    assert.equal(stored === null, ordinary === 'ready', name);
    assert.equal(f.limits.providerStatus(key).state, 'busy', name);
    assert.equal(f.limits.startProvider(key).state, 'provider-busy', name);
    f.limits.release(ticket);
    assert.equal(describe(f.limits.providerStatus(key), f.now), ordinary, name);
  }
});

test('a stored problem only gets worse, in every order', t => {
  const wait = seconds => problem({ status: 429, retryAfterMs: seconds * 1000 }), rejectedKey = problem({ status: 401 });
  for (const [errors, expected] of [
    [[wait(60), wait(300)], 'cooldown/unavailable/300000'],
    [[wait(300), wait(60)], 'cooldown/unavailable/300000'],
    [[wait(60), problem({ status: 500 })], 'cooldown/unavailable/60000'],
    [[wait(3600), rejectedKey], 'paused/auth/3600000'],
    [[rejectedKey, wait(3600)], 'paused/auth/3600000'],
    [[rejectedKey, problem({ status: 404 })], 'paused/auth'],
    [[wait(60), problem({ cancelled: true }), problem({ status: 400 })], 'cooldown/unavailable/60000'],
  ]) {
    const f = fixture(t), { ticket, store } = held(f);
    errors.forEach(store);
    f.limits.release(ticket);
    assert.equal(describe(f.limits.providerStatus(key), f.now), expected);
  }
});

test('a record or release with an old ticket changes nothing', t => {
  const f = fixture(t), old = held(f);
  f.restart(); f.tick(30_000);
  const current = f.limits.startProvider(key);
  assert.equal(old.store(problem({ status: 401 })).stored, null);
  f.limits.release(old.ticket);
  assert.equal(f.limits.providerStatus(key).state, 'busy');
  assert.equal(f.limits.finish(current), true);
  assert.equal(f.limits.providerStatus(key).state, 'ready');
});

test('a rejected key with a wait: no check before the wait ends, also after a restart', t => {
  const f = fixture(t), { ticket, store } = held(f);
  store(problem({ status: 429, retryAfterMs: 3_600_000 })); store(problem({ status: 401 }));
  const retryAt = f.now + 3_600_000;
  f.tick(1000); f.restart(); // the process ended with requests open
  assert.equal(f.limits.finish(ticket), false);
  assert.deepEqual(f.limits.providerStatus(key), { state: 'paused', reason: 'auth', retryAt });
  assert.equal(f.limits.startProvider(key, { verification: true }).state, 'provider-paused');
  f.tick(retryAt - f.now);
  assert.deepEqual(f.limits.providerStatus(key), { state: 'paused', reason: 'auth' });
  assert.equal(f.limits.startProvider(key).state, 'provider-paused', 'ordinary work still waits for the check');
  assert.equal(f.limits.finish(f.limits.startProvider(key, { verification: true })), true);
  assert.deepEqual(f.limits.providerStatus(key), { state: 'ready', reason: null });
});

test('a restart keeps a later deadline that was stored while requests were open', t => {
  const f = fixture(t), { store } = held(f);
  store(problem({ status: 429, retryAfterMs: 3_600_000 }));
  const retryAt = f.now + 3_600_000;
  f.tick(1000); f.restart();
  assert.deepEqual(f.limits.providerStatus(key), { state: 'cooldown', reason: 'interrupted', retryAt });
});

test('restart recovery is unchanged for a run that sends one request at a time', t => {
  // finish() is the only writer at 1. It never leaves a future deadline under
  // an open ticket, so "the later deadline wins" cannot change the result.
  for (const [prepare, expected] of [
    [() => {}, 'cooldown/interrupted/30000'],
    [f => { f.limits.finish(f.limits.startProvider(key), problem({ status: 429, retryAfterMs: 60_000 })); f.tick(60_000); }, 'cooldown/interrupted/900000'],
    [f => { f.limits.finish(f.limits.startProvider(key), problem({ status: 500 })); f.tick(30_000); }, 'cooldown/interrupted/900000'],
  ]) {
    const f = fixture(t);
    prepare(f);
    f.limits.startProvider(key);
    f.restart();
    assert.equal(describe(f.limits.providerStatus(key), f.now), expected);
  }
  const f = fixture(t);
  f.limits.finish(f.limits.startProvider(key), problem({ status: 401 }));
  f.limits.startProvider(key, { verification: true });
  f.restart();
  assert.equal(describe(f.limits.providerStatus(key), f.now), 'paused/auth');
});
