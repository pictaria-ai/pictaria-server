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
