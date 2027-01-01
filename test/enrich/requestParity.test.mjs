// A run with a limit of 1, or without one, does exactly what Server 1.4.0 did.
// The fixture holds what 1.4.0 itself did with the same made-up answers. To
// make it again, run this file with TRACE_OUT=<file> inside a 1.4.0 checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './helpers.mjs';
import { photoIds, requestWorld, settle, START } from './requestWorld.mjs';

const FIXTURE = join(REPO_ROOT, 'test/fixtures/enrich-one-request-at-a-time.json');
// Request number → what the provider answers. Every other request succeeds.
const scripts = {
  'every answer succeeds': {},
  'one photo is refused for its content': { 3: [400] },
  'a rate limit with one minute, then fine': { 3: [429, 60] },
  'a recovery request fails': { 3: [503, 60], 4: [503] },
  'a rejected key': { 4: [401] },
  'a server error': { 5: [500] },
  'a wait of one hour': { 2: [429, 3600] },
  'the provider refuses every photo': Object.fromEntries(photoIds(20).map((_, i) => [i + 1, [400]])),
  'an answer in the wrong format': { 2: 'format' },
  'an answer in the wrong format, twice': { 2: 'format', 3: 'format' },
  'Cancel during a request': { 4: 'cancel' },
  'a network failure': { 2: 'lose' },
};

async function trace(name, limit) {
  const script = scripts[name];
  return requestWorld({ limit, photos: 12 }, async world => {
    await world.start();
    for (let i = 0; i < 400 && world.runner.isRunning(); i++) {
      const [request] = world.open();
      if (!request) { await world.advance(1000); continue; }
      const answer = script[world.sent.length];
      await world.advance(2000);
      if (answer === 'cancel') world.runner.cancel();
      else if (answer === 'format') request.ok({ not: 'the format' });
      else if (answer === 'lose') request.lose();
      else if (answer) request.fail(...answer);
      else request.ok();
      await settle(12);
    }
    const status = world.runner.status();
    return JSON.parse(JSON.stringify({
      sent: world.sent.map(request => `${request.photo} at ${(request.at - START) / 1000}s`), peak: world.peak,
      rows: world.repo.db.prepare('SELECT asset_id,status,error FROM processing_runs ORDER BY rowid').all(),
      timings: world.repo.db.prepare('SELECT asset_id,outcome,error_kind,attempt_count FROM enrich_photo_executions ORDER BY id').all(),
      connection: world.connection(), history: world.history(),
      status: { fields: Object.keys(status), counters: status.counters, live: status.liveCounters, progress: status.progress,
        error: status.error, cancelled: status.cancelled },
      log: world.log(),
    }));
  });
}

if (process.env.TRACE_OUT) {
  const all = {};
  for (const name of Object.keys(scripts)) all[name] = await trace(name);
  writeFileSync(process.env.TRACE_OUT, `${JSON.stringify(all, null, 1)}\n`);
} else {
  const before = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  for (const limit of [undefined, 1]) for (const name of Object.keys(scripts)) {
    test(`${limit === undefined ? 'no limit set' : 'a limit of 1'}: ${name}`, async () => {
      assert.deepEqual(await trace(name, limit), before[name]);
    });
  }

  test('the limit is part of a run’s record only above 1, and never of what decides whether a photo is analyzed again', async () => {
    const seen = {};
    for (const limit of [undefined, 1, 4]) await requestWorld({ limit, photos: 1 }, async world => {
      await world.start();
      const { configurationId, inferenceId } = world.runner.status();
      const snapshot = JSON.parse(world.repo.db.prepare('SELECT snapshot_json FROM enrich_configurations WHERE id=?').get(configurationId).snapshot_json);
      seen[limit] = { configurationId, inferenceId, recorded: snapshot.processing.requestLimit };
    });
    assert.deepEqual(seen[1], seen[undefined]);
    assert.equal(seen[1].recorded, undefined);
    assert.equal(seen[4].recorded, 4);
    assert.notEqual(seen[4].configurationId, seen[1].configurationId);
    assert.equal(seen[4].inferenceId, seen[1].inferenceId);
  });
}
