import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Repository } from '../../src/enrich/repository.mjs';
import { CaptionWritebackService } from '../../src/enrich/captionWriteback.mjs';
import { ImmichApiError, ImmichClient } from '../../src/immich.mjs';

async function withRepo(work) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-capwb-'));
  const repo = new Repository(join(dir, 'enrichment.sqlite'));
  repo.initSchema();
  try {
    return await work(repo);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function enrich(repo, assetId, caption) {
  repo.upsertAsset({ id: assetId });
  repo.recordProcessingRun({
    assetId,
    provider: 'local_lmstudio',
    model: 'qwen-vl',
    promptVersion: 'v1',
    taxonomyVersion: 'v1',
    status: 'succeeded',
    normalizedOutput: { caption, short_caption: caption.slice(0, 12) },
  });
}

function fakeImmich({ descriptions = {}, missing = [] } = {}) {
  const updates = [];
  const reads = [];
  const immich = {
    updates,
    reads,
    restarting: false,
    searchDown: false,
    async searchMetadata() {
      if (immich.searchDown) throw new ImmichApiError('Immich request failed with status 503', 503);
      if (immich.restarting) throw new ImmichApiError('Cannot POST /api/search/metadata', 404);
      return { assets: { items: [{ id: 'another-photo' }] } };
    },
    async getAsset(assetId) {
      reads.push(assetId);
      if (immich.restarting) throw new ImmichApiError(`Cannot GET /api/assets/${assetId}`, 404);
      if (missing.includes(assetId)) {
        throw new ImmichApiError('Not found or no asset.read access', 400);
      }
      return { id: assetId, type: 'IMAGE', exifInfo: { description: descriptions[assetId] ?? '' } };
    },
    async assetUpdateMethod() {
      return 'PATCH';
    },
    async updateAsset(assetId, body) {
      updates.push({ assetId, ...body });
      descriptions[assetId] = body.description;
      return { id: assetId };
    },
  };
  return immich;
}

const row = (repo, assetId) => ({
  ...repo.db.prepare('SELECT status, attempts, last_error FROM caption_writeback WHERE asset_id = ?').get(assetId),
});

async function until(condition) {
  for (let i = 0; i < 400 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(condition(), 'timed out');
}

function service(repo, immich, { enabled = true } = {}) {
  return new CaptionWritebackService({ repo, immich, config: { enrichEnabled: true, captionWriteback: enabled } });
}

// --- repository queue ---

test('enqueue queues once and resets non-pending rows', async () => {
  await withRepo((repo) => {
    enrich(repo, 'a1', 'A dog on a beach.');
    assert.equal(repo.captionWritebackEnqueue(['a1']), 1);
    assert.equal(repo.captionWritebackEnqueue(['a1']), 0); // already pending

    repo.captionWritebackMark('a1', { status: 'written', writtenDescription: 'A dog on a beach.' });
    assert.equal(repo.captionWritebackEnqueue(['a1']), 1); // written → pending again
    assert.equal(repo.captionWritebackCounts().pending, 1);
  });
});

test('backfill queues captioned assets, retries failures, re-queues changed captions only', async () => {
  await withRepo((repo) => {
    enrich(repo, 'a1', 'First caption.');
    enrich(repo, 'a2', 'Second caption.');
    enrich(repo, 'a3', ''); // enriched but no caption
    assert.equal(repo.captionWritebackBackfill(), 2);

    repo.captionWritebackMark('a1', { status: 'written', writtenDescription: 'First caption.' });
    repo.captionWritebackMark('a2', { status: 'skipped', note: 'existing description kept' });
    assert.equal(repo.captionWritebackBackfill(), 0); // written unchanged + skipped stay put

    enrich(repo, 'a1', 'First caption, improved.'); // re-enrichment changed the caption
    repo.captionWritebackMark('a1', { status: 'written', writtenDescription: 'First caption.' });
    assert.equal(repo.captionWritebackBackfill(), 1); // only the changed one re-queues

    repo.captionWritebackMark('a1', { status: 'failed', note: 'boom' });
    assert.equal(repo.captionWritebackBackfill(), 1); // failed rows retry
  });
});

test('failure rotates to the back and gives up after maxAttempts', async () => {
  await withRepo((repo) => {
    enrich(repo, 'a1', 'Caption one.');
    enrich(repo, 'a2', 'Caption two.');
    repo.captionWritebackEnqueue(['a1', 'a2']);

    assert.equal(repo.captionWritebackNext(1)[0].assetId, 'a1');
    repo.captionWritebackFailure('a1', 'immich down', { maxAttempts: 2 });
    assert.equal(repo.captionWritebackNext(1)[0].assetId, 'a2'); // a1 rotated back

    repo.captionWritebackFailure('a1', 'immich down again', { maxAttempts: 2 });
    const counts = repo.captionWritebackCounts();
    assert.equal(counts.failed, 1);
    assert.equal(counts.pending, 1);
  });
});

test('next carries the current caption and prior write', async () => {
  await withRepo((repo) => {
    enrich(repo, 'a1', 'A mountain lake.');
    repo.captionWritebackEnqueue(['a1']);
    const [item] = repo.captionWritebackNext(5);
    assert.equal(item.caption, 'A mountain lake.');
    assert.equal(item.writtenDescription, null);
  });
});

// --- worker push semantics ---

test('pushOne fills an empty description and records what it wrote', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A dog on a beach.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = fakeImmich();
    await service(repo, immich).pushOne(repo.captionWritebackNext(1)[0]);

    assert.deepEqual(immich.reads, ['a1']);
    assert.deepEqual(immich.updates, [{ assetId: 'a1', description: 'A dog on a beach.' }]);
    assert.equal(repo.captionWritebackCounts().written, 1);
    repo.captionWritebackEnqueue(['a1']);
    assert.equal(repo.captionWritebackNext(1)[0].writtenDescription, 'A dog on a beach.');
  });
});

test('pushOne never touches a human-typed description', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A dog on a beach.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = fakeImmich({ descriptions: { a1: 'Rex at Ocean Beach, 2019' } });
    await service(repo, immich).pushOne(repo.captionWritebackNext(1)[0]);

    assert.equal(immich.updates.length, 0);
    assert.equal(repo.captionWritebackCounts().skipped, 1);
  });
});

test('pushOne updates our own earlier write when the caption changed', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A dog on a beach.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = fakeImmich();
    const worker = service(repo, immich);
    await worker.pushOne(repo.captionWritebackNext(1)[0]);

    enrich(repo, 'a1', 'A golden retriever on a beach at sunset.');
    repo.captionWritebackEnqueue(['a1']);
    await worker.pushOne(repo.captionWritebackNext(1)[0]);

    assert.equal(immich.updates.length, 2);
    assert.equal(immich.updates[1].description, 'A golden retriever on a beach at sunset.');
    assert.equal(repo.captionWritebackCounts().written, 1);
  });
});

test('pushOne treats an already-matching description as written without a call', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A dog on a beach.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = fakeImmich({ descriptions: { a1: 'A dog on a beach.' } });
    await service(repo, immich).pushOne(repo.captionWritebackNext(1)[0]);

    assert.equal(immich.updates.length, 0);
    assert.equal(repo.captionWritebackCounts().written, 1);
  });
});

test('pushOne marks assets missing from Immich as skipped', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A dog on a beach.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = fakeImmich({ missing: ['a1'] });
    await service(repo, immich).pushOne(repo.captionWritebackNext(1)[0]);

    // The text claims no more than the answer shows: the photo may be
    // deleted, locked, or owned by another account.
    assert.deepEqual(row(repo, 'a1'), {
      status: 'skipped', attempts: 0, last_error: 'Immich no longer shows this photo to Pictaria.',
    });
  });
});

test('while Immich restarts, captions wait without losing an attempt and are written afterwards', async () => {
  await withRepo(async (repo) => {
    for (const id of ['a1', 'a2', 'a3']) enrich(repo, id, `Caption of ${id}.`);
    repo.captionWritebackEnqueue(['a1', 'a2', 'a3']);
    const immich = fakeImmich();
    immich.restarting = true;
    const writeback = service(repo, immich);
    writeback.start();
    try {
      await until(() => writeback.status().lastError);
      assert.match(writeback.status().lastError, /not answering normally right now.*stays queued/);
      assert.deepEqual(immich.reads, ['a1'], 'the rest of the batch waits too');
      for (const id of ['a1', 'a2', 'a3']) assert.deepEqual([row(repo, id).status, row(repo, id).attempts], ['pending', 0]);
      // Longer than the five attempts of an ordinary failure.
      for (let retry = 2; retry <= 7; retry += 1) {
        await until(() => writeback._wake);
        writeback.wake();
        await until(() => immich.reads.length === retry);
      }
      assert.equal(repo.captionWritebackCounts().pending, 3);

      immich.restarting = false;
      await until(() => writeback._wake);
      writeback.wake();
      await until(() => repo.captionWritebackCounts().written === 3);
      assert.equal(writeback.status().lastError, null);
    } finally {
      await writeback.stop();
    }
  });
});

test('a waiting caption does not hold up another one, even one that failed before', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'Caption one.');
    enrich(repo, 'a2', 'Caption two.');
    repo.captionWritebackEnqueue(['a1', 'a2']);
    await new Promise((resolve) => setTimeout(resolve, 5));
    repo.captionWritebackFailure('a2', 'one bad moment');
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Immich shows a2 but not a1, and its search is out of order for good.
    const immich = fakeImmich({ missing: ['a1'] });
    immich.searchDown = true;
    const writeback = service(repo, immich);
    writeback.start();
    try {
      await until(() => writeback._wake);
      writeback.wake();
      await until(() => repo.captionWritebackCounts().written === 1);
      assert.deepEqual(immich.updates.map((update) => update.assetId), ['a2']);
      assert.deepEqual([row(repo, 'a1').status, row(repo, 'a1').attempts], ['pending', 0]);
    } finally {
      await writeback.stop();
    }
  });
});

test('backfill checks photos again that Immich did not show, but keeps a human description skipped', async () => {
  await withRepo(async (repo) => {
    const ids = ['gone', 'gone-before-1.2.7', 'human'];
    for (const id of ids) enrich(repo, id, `Caption of ${id}.`);
    repo.captionWritebackEnqueue(ids);
    const immich = fakeImmich({ missing: ['gone'], descriptions: { human: 'My own words.' } });
    for (const item of repo.captionWritebackNext()) {
      if (item.assetId !== 'gone-before-1.2.7') await service(repo, immich).pushOne(item);
    }
    repo.captionWritebackMark('gone-before-1.2.7', { status: 'skipped', note: 'asset not found in Immich' });
    assert.equal(repo.captionWritebackCounts().skipped, 3);

    assert.equal(repo.captionWritebackBackfill(), 2);
    assert.deepEqual(repo.captionWritebackNext().map((item) => item.assetId).sort(), ['gone', 'gone-before-1.2.7']);
    assert.deepEqual(row(repo, 'human'), { status: 'skipped', attempts: 0, last_error: 'existing description kept' });
  });
});

test('stop resolves promptly while the worker idles', async () => {
  await withRepo(async (repo) => {
    const writeback = service(repo, fakeImmich());
    writeback.start();

    const started = Date.now();
    await writeback.stop();

    // An idle loop parks in a 5s poll sleep; stop must wake it, not wait it out.
    assert.ok(Date.now() - started < 1000, 'stop should not wait out the idle poll');
  });
});

test('stop waits for the in-flight write to finish', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A quiet lake at dawn.');
    repo.captionWritebackEnqueue(['a1']);
    let releaseWrite;
    let writeStarted;
    const writeRunning = new Promise((resolve) => {
      writeStarted = resolve;
    });
    const writeback = service(repo, fakeImmich());
    writeback.pushOne = () => {
      writeStarted();
      return new Promise((resolve) => {
        releaseWrite = resolve;
      });
    };

    writeback.start();
    await writeRunning;

    let stopped = false;
    const stopPromise = writeback.stop().then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(stopped, false, 'stop must wait for the in-flight write');

    releaseWrite();
    await stopPromise;
    assert.equal(stopped, true);
  });
});

test('status reports the live toggle and queue counts', async () => {
  await withRepo((repo) => {
    enrich(repo, 'a1', 'A dog on a beach.');
    const worker = service(repo, fakeImmich(), { enabled: false });
    assert.equal(worker.status().enabled, false);
    assert.equal(worker.backfill(), 1);
    assert.equal(worker.status().pending, 1);
  });
});


test('Enrich master switch pauses pending captions, preserves preferences, and resumes safely', async () => {
  await withRepo(async repo => {
    enrich(repo, 'a1', 'A lake.'); enrich(repo, 'a2', 'A mountain.');
    repo.captionWritebackEnqueue(['a1', 'a2']);
    const immich = fakeImmich(); const worker = service(repo, immich);
    worker.config.enrichEnabled = false;
    worker.start();
    try {
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(immich.reads.length, 0);
      assert.equal(worker.status().paused, true);
      assert.equal(worker.status().enabled, false);
      assert.equal(worker.config.captionWriteback, true);
      assert.equal(worker.status().pending, 2);
      worker.config.enrichEnabled = true;
      const update = immich.updateAsset;
      immich.updateAsset = async (...args) => { await update(...args); worker.config.enrichEnabled = false; };
      worker.wake();
      for (let i = 0; i < 100 && !immich.updates.length; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(immich.updates.length, 1);
      assert.equal(worker.status().pending, 1, 'remaining batch pauses after the in-flight write');
      immich.updateAsset = update; worker.config.enrichEnabled = true; worker.wake();
      for (let i = 0; i < 100 && worker.status().pending; i++) await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(worker.status().written, 2);
    } finally { await worker.stop(); }
  });
});

test('an answer without the details of a photo never leads to a write', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A lake.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = fakeImmich({ descriptions: { a1: 'My own words' } });
    const { getAsset } = immich;
    immich.getAsset = async (assetId) => ({ id: assetId }); // the client's answer to an empty response
    const worker = service(repo, immich);
    worker.start();
    try {
      await until(() => row(repo, 'a1').last_error);
      assert.deepEqual(row(repo, 'a1'), {
        status: 'pending', attempts: 0, last_error: 'Immich answered without the details of a photo. The photo stays queued.',
      });
      immich.getAsset = getAsset;
      worker.wake();
      await until(() => row(repo, 'a1').status === 'skipped');
      assert.equal(immich.updates.length, 0);
    } finally { await worker.stop(); }
  });
});

test('disabling Enrich during the description read leaves the caption pending without writing', async () => {
  await withRepo(async repo => {
    enrich(repo, 'a1', 'A lake.'); repo.captionWritebackEnqueue(['a1']);
    const immich = fakeImmich(); const worker = service(repo, immich);
    immich.getAsset = async () => { worker.config.enrichEnabled = false; return { id: 'a1', type: 'IMAGE', exifInfo: { description: '' } }; };
    await worker.pushOne(repo.captionWritebackNext(1)[0]);
    assert.equal(immich.updates.length, 0); assert.equal(worker.status().pending, 1);
  });
});

// --- PATCH or PUT, through the real client ---

// A small Immich behind fetch. serves: the methods of /assets/{id}; version:
// the answer of /server/version, or null when it cannot be read. onUpdate sees
// each update first and may return a Response to answer it differently.
function versionedImmich({ version, serves = ['PUT', 'PATCH'], descriptions = {}, onUpdate = () => null }) {
  const requests = [];
  const state = { version, serves, descriptions, requests };
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  state.fetch = async (url, { method, body }) => {
      const path = new URL(url).pathname.replace('/api', '');
      requests.push(`${method} ${path}`);
      if (path === '/server/version') return state.version ? json(state.version) : json({ message: 'bad gateway' }, 502);
      if (path === '/search/metadata') return json({ assets: { items: [{ id: 'another-photo' }] } });
      const id = path.replace('/assets/', '');
      const photo = () => json({ id, type: 'IMAGE', exifInfo: { description: state.descriptions[id] ?? '' } });
      if (method === 'GET') return photo();
      const answer = await onUpdate({ method, id, state });
      if (answer) return answer;
      if (!state.serves.includes(method)) return json({ message: `Cannot ${method} /api${path}` }, 404);
      state.descriptions[id] = JSON.parse(body).description;
      return photo();
  };
  state.client = new ImmichClient({ baseUrl: 'http://immich.test', apiKey: 'test-key', fetchImpl: state.fetch });
  return state;
}

async function runWorker(repo, client, work) {
  const worker = service(repo, client);
  worker.start();
  try {
    await work({
      worker,
      // Skips the pause after an error.
      retry: async () => { await until(() => worker._wake); worker.wake(); },
    });
  } finally {
    await worker.stop();
  }
}

test('captions are written with PATCH from Immich 3.0 and with PUT on 2.x or an unknown version', async () => {
  for (const [version, serves, method] of [
    [{ major: 2, minor: 7, patch: 5 }, ['PUT'], 'PUT'],
    [{ major: 3, minor: 4, patch: 3, prerelease: null }, ['PUT', 'PATCH'], 'PATCH'],
    [{ major: 4, minor: 0, patch: 1, prerelease: null }, ['PUT', 'PATCH'], 'PATCH'],
    [{ major: 5, minor: 0, patch: 0, prerelease: null }, ['PATCH'], 'PATCH'],
    [null, ['PUT'], 'PUT'],
    [null, ['PUT', 'PATCH'], 'PUT'],
  ]) {
    await withRepo(async (repo) => {
      for (const id of ['a1', 'a2']) enrich(repo, id, `Caption of ${id}.`);
      repo.captionWritebackEnqueue(['a1', 'a2']);
      const immich = versionedImmich({ version, serves });
      await runWorker(repo, immich.client, async ({ worker }) => {
        await until(() => repo.captionWritebackCounts().written === 2);
        assert.equal(worker.status().lastError, null);
      });
      // The version is never asked between a photo's read and its write.
      assert.deepEqual(immich.requests, [
        'GET /server/version', 'GET /assets/a1', `${method} /assets/a1`,
        'GET /server/version', 'GET /assets/a2', `${method} /assets/a2`,
      ]);
      assert.deepEqual(immich.descriptions, { a1: 'Caption of a1.', a2: 'Caption of a2.' });
    });
  }
});

test('an Immich upgrade changes the method without a restart', async () => {
  await withRepo(async (repo) => {
    for (const id of ['a1', 'a2']) enrich(repo, id, `Caption of ${id}.`);
    const immich = versionedImmich({ version: { major: 2, minor: 7, patch: 5 }, serves: ['PUT'] });
    await runWorker(repo, immich.client, async ({ worker, retry }) => {
      worker.enqueue(['a1']);
      await until(() => repo.captionWritebackCounts().written === 1);
      immich.version = { major: 5, minor: 0, patch: 0, prerelease: null };
      immich.serves = ['PATCH'];
      worker.enqueue(['a2']);
      await retry();
      await until(() => repo.captionWritebackCounts().written === 2);
    });
    assert.deepEqual(immich.requests.filter((request) => /^(PUT|PATCH) /.test(request)), ['PUT /assets/a1', 'PATCH /assets/a2']);
  });
});

test('a PATCH answered with 404 or 405 is followed by one PUT, after a new look at the description', async () => {
  for (const status of [404, 405]) {
    await withRepo(async (repo) => {
      enrich(repo, 'a1', 'A lake.');
      repo.captionWritebackEnqueue(['a1']);
      const immich = versionedImmich({
        version: { major: 3, minor: 4, patch: 3, prerelease: null },
        onUpdate: ({ method }) => (method === 'PATCH' ? new Response('', { status }) : null),
      });
      await runWorker(repo, immich.client, async () => {
        await until(() => row(repo, 'a1').status === 'written');
      });
      assert.equal(row(repo, 'a1').attempts, 0);
      assert.deepEqual(immich.requests, ['GET /server/version',
        'GET /assets/a1', 'PATCH /assets/a1', 'GET /assets/a1', 'PUT /assets/a1']);
    });
  }
});

test('when Immich stops answering normally, the batch waits without spending attempts or falling back to PUT', async () => {
  for (const status of [null, 500, 502, 503, 401, 403, 408, 429]) {
    await withRepo(async (repo) => {
      for (const id of ['a1', 'a2']) enrich(repo, id, `Caption of ${id}.`);
      repo.captionWritebackEnqueue(['a1', 'a2']);
      let down = true;
      const immich = versionedImmich({
        version: IMMICH_4,
        onUpdate: () => {
          if (!down) return null;
          if (status === null) throw new TypeError('fetch failed');
          return new Response('', { status });
        },
      });
      await runWorker(repo, immich.client, async ({ worker, retry }) => {
        await until(() => worker._wake);
        assert.deepEqual(immich.requests, ['GET /server/version', 'GET /assets/a1', 'PATCH /assets/a1']);
        assert.match(worker.status().lastError, status === null ? /fetch failed/ : new RegExp(`status ${status}`));
        assert.deepEqual(row(repo, 'a1'), { status: 'pending', attempts: 0, last_error: worker.status().lastError });
        assert.deepEqual(row(repo, 'a2'), { status: 'pending', attempts: 0, last_error: null });

        down = false;
        await retry();
        await until(() => worker.status().written === 2);
        assert.equal(worker.status().lastError, null);
        assert.deepEqual(immich.descriptions, { a1: 'Caption of a1.', a2: 'Caption of a2.' });
      });
    });
  }
});

test('a 400 on a caption costs one attempt, but a 502 after four refusals leaves the fifth attempt available', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A lake.');
    repo.captionWritebackEnqueue(['a1']);
    const statuses = [400, 400, 400, 400, 502, 400];
    const immich = versionedImmich({
      version: IMMICH_4,
      onUpdate: () => new Response('', { status: statuses.shift() }),
    });
    await runWorker(repo, immich.client, async ({ worker, retry }) => {
      for (const attempts of [1, 2, 3, 4, 4, 5]) {
        await until(() => worker._wake);
        assert.equal(row(repo, 'a1').attempts, attempts);
        assert.equal(row(repo, 'a1').status, attempts === 5 ? 'failed' : 'pending');
        if (attempts < 5) await retry();
      }
    });
    assert.deepEqual(updatesOf(immich), Array(6).fill('PATCH /assets/a1'));
  });
});

test('neither an unreadable PATCH answer nor a failed photo read leads to a PUT', async () => {
  for (const [path, answer, attempts] of [
    ['PATCH /assets/a1', () => new Response('not JSON'), 0],
    ['GET /assets/a1', () => new Response('', { status: 405 }), 1],
  ]) {
    await withRepo(async (repo) => {
      enrich(repo, 'a1', 'A lake.');
      repo.captionWritebackEnqueue(['a1']);
      const immich = versionedImmich({ version: { major: 4, minor: 0, patch: 1, prerelease: null } });
      const client = new ImmichClient({
        baseUrl: 'http://immich.test',
        apiKey: 'test-key',
        fetchImpl: async (url, options) => {
          const response = await immich.fetch(url, options);
          return `${options.method} ${new URL(url).pathname.replace('/api', '')}` === path ? answer() : response;
        },
      });
      await runWorker(repo, client, async () => {
        await until(() => row(repo, 'a1').last_error);
      });
      assert.deepEqual([row(repo, 'a1').status, row(repo, 'a1').attempts], ['pending', attempts]);
      assert.ok(!immich.requests.some((request) => request.startsWith('PUT ')), path);
    });
  }
});

test('a PATCH that is refused and its PUT cost one attempt together, up to the usual five', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A lake.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = versionedImmich({ version: { major: 4, minor: 0, patch: 1, prerelease: null }, serves: [] });
    const updates = () => immich.requests.filter((request) => /^(PUT|PATCH) /.test(request)).length;
    await runWorker(repo, immich.client, async ({ retry }) => {
      for (let attempt = 1; attempt <= 5; attempt += 1) {
        await until(() => row(repo, 'a1').attempts === attempt);
        assert.equal(updates(), attempt * 2);
        assert.equal(row(repo, 'a1').status, attempt < 5 ? 'pending' : 'failed');
        if (attempt < 5) await retry();
      }
    });
    assert.equal(row(repo, 'a1').last_error, 'Cannot PUT /api/assets/a1');
    // Still there for Write existing captions now.
    assert.equal(repo.captionWritebackBackfill(), 1);
  });
});

test('an unreadable version costs no attempt of its own', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A lake.');
    repo.captionWritebackEnqueue(['a1']);
    // An Immich 5 whose version cannot be read at first: PUT is refused once.
    const immich = versionedImmich({ version: null, serves: ['PATCH'] });
    await runWorker(repo, immich.client, async ({ retry }) => {
      await until(() => row(repo, 'a1').attempts === 1);
      assert.equal(row(repo, 'a1').status, 'pending');
      immich.version = { major: 5, minor: 0, patch: 0, prerelease: null };
      await retry();
      await until(() => row(repo, 'a1').status === 'written');
    });
    assert.equal(row(repo, 'a1').attempts, 1);
    assert.deepEqual(immich.requests.filter((request) => /^(PUT|PATCH) /.test(request)), ['PUT /assets/a1', 'PATCH /assets/a1']);
  });
});

test('a PATCH whose answer is lost is not written twice, and a later edit by a person is kept', async () => {
  for (const [afterwards, status] of [['A lake.', 'written'], ['My own words', 'skipped']]) {
    await withRepo(async (repo) => {
      enrich(repo, 'a1', 'A lake.');
      repo.captionWritebackEnqueue(['a1']);
      const immich = versionedImmich({
        version: { major: 4, minor: 0, patch: 1, prerelease: null },
        onUpdate: ({ id, state }) => {
          state.descriptions[id] = afterwards;
          return new Response('bad gateway', { status: 502 });
        },
      });
      await runWorker(repo, immich.client, async ({ retry }) => {
        await until(() => row(repo, 'a1').last_error);
        assert.equal(row(repo, 'a1').attempts, 0);
        await retry();
        await until(() => row(repo, 'a1').status !== 'pending');
      });
      assert.equal(row(repo, 'a1').status, status);
      assert.equal(immich.descriptions.a1, afterwards);
      assert.equal(immich.requests.filter((request) => /^(PUT|PATCH) /.test(request)).length, 1);
    });
  }
});

const IMMICH_2 = { major: 2, minor: 7, patch: 5 };
const IMMICH_4 = { major: 4, minor: 0, patch: 1, prerelease: null };
const refused = () => new Response('{"message":"Method Not Allowed"}', { status: 405 });
const updatesOf = (immich) => immich.requests.filter((request) => /^(PUT|PATCH) /.test(request));

// One client and two servers. switchToA() and switchToB() do what saving a new
// address and key in Settings does.
function twoServers(a, b) {
  const client = new ImmichClient({
    baseUrl: 'http://a.test',
    apiKey: 'key-a',
    fetchImpl: (url, options) => (new URL(url).hostname === 'a.test' ? a : b).fetch(url, options),
  });
  const use = (name) => () => { client.baseUrl = `http://${name}.test`; client.apiKey = `key-${name}`; };
  return { client, switchToA: use('a'), switchToB: use('b') };
}

test('a PATCH refused after Settings moved to another Immich writes nothing there unread', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A lake.');
    repo.captionWritebackEnqueue(['a1']);
    let servers;
    const a = versionedImmich({ version: IMMICH_4, onUpdate: () => { servers.switchToB(); return refused(); } });
    const b = versionedImmich({ version: IMMICH_4, descriptions: { a1: 'My own words' } });
    servers = twoServers(a, b);
    await runWorker(repo, servers.client, async () => {
      await until(() => row(repo, 'a1').status !== 'pending');
    });
    assert.deepEqual(row(repo, 'a1'), { status: 'skipped', attempts: 0, last_error: 'existing description kept' });
    assert.equal(b.descriptions.a1, 'My own words');
    assert.deepEqual([updatesOf(a), updatesOf(b)], [['PATCH /assets/a1'], []]);
  });
});

test('a description read before Settings moved to another Immich does not decide a write there', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A lake.');
    repo.captionWritebackEnqueue(['a1']);
    const a = versionedImmich({ version: IMMICH_4 });
    const b = versionedImmich({ version: IMMICH_4, descriptions: { a1: 'My own words' } });
    const servers = twoServers(a, b);
    const answer = a.fetch;
    a.fetch = async (url, options) => {
      const response = await answer(url, options);
      if (String(url).endsWith('/assets/a1')) servers.switchToB();
      return response;
    };
    await runWorker(repo, servers.client, async () => {
      await until(() => row(repo, 'a1').status !== 'pending');
    });
    assert.deepEqual([row(repo, 'a1').status, row(repo, 'a1').attempts], ['skipped', 0]);
    assert.deepEqual([updatesOf(a), updatesOf(b), b.descriptions.a1], [[], [], 'My own words']);
  });
});

test('after Settings moved to an Immich 2, the rest of the batch is written with PUT', async () => {
  await withRepo(async (repo) => {
    for (const id of ['a1', 'a2']) enrich(repo, id, `Caption of ${id}.`);
    repo.captionWritebackEnqueue(['a1', 'a2']);
    let servers;
    const a = versionedImmich({ version: IMMICH_4, onUpdate: () => servers.switchToB() });
    // A proxy in front of this one refuses methods it does not know.
    const b = versionedImmich({
      version: IMMICH_2,
      serves: ['PUT'],
      onUpdate: ({ method }) => (method === 'PATCH' ? new Response('', { status: 403 }) : null),
    });
    servers = twoServers(a, b);
    await runWorker(repo, servers.client, async () => {
      await until(() => row(repo, 'a2').status === 'written' || row(repo, 'a2').attempts > 0);
    });
    assert.deepEqual([row(repo, 'a2').status, row(repo, 'a2').attempts], ['written', 0]);
    assert.deepEqual([updatesOf(a), updatesOf(b)], [['PATCH /assets/a1'], ['PUT /assets/a2']]);
  });
});

test('pausing or stopping while a PATCH is being refused prevents the PUT and keeps the caption queued', async () => {
  for (const pause of [
    (worker) => { worker.config.enrichEnabled = false; },
    (worker) => { worker.config.captionWriteback = false; },
    (worker) => { worker.stop(); },
  ]) {
    await withRepo(async (repo) => {
      enrich(repo, 'a1', 'A lake.');
      repo.captionWritebackEnqueue(['a1']);
      let worker;
      const immich = versionedImmich({ version: IMMICH_4, onUpdate: () => { pause(worker); return refused(); } });
      worker = service(repo, immich.client);
      worker.start();
      await until(() => updatesOf(immich).length === 1);
      await until(() => worker._wake || !worker._running);
      await worker.stop();
      assert.deepEqual(updatesOf(immich), ['PATCH /assets/a1']);
      assert.deepEqual([row(repo, 'a1').status, row(repo, 'a1').attempts], ['pending', 0]);
    });
  }
});

test('a person\'s edit made while a PATCH is being refused is kept', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A lake.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = versionedImmich({
      version: IMMICH_4,
      onUpdate: ({ id, method, state }) => {
        if (method !== 'PATCH') return null;
        state.descriptions[id] = 'My own words';
        return refused();
      },
    });
    await runWorker(repo, immich.client, async () => {
      await until(() => row(repo, 'a1').status !== 'pending');
    });
    assert.equal(immich.descriptions.a1, 'My own words');
    assert.deepEqual([row(repo, 'a1').status, row(repo, 'a1').attempts], ['skipped', 0]);
  });
});

// Lets a test answer the photo reads that follow a refused PATCH.
function onReadsAfterRefusal(immich, answer) {
  const { fetch } = immich;
  let reads = 0;
  immich.fetch = async (url, options) => {
    const isRepeat = options.method === 'GET' && /\/assets\/a1$/.test(String(url)) && updatesOf(immich).length > 0;
    const response = await fetch(url, options);
    return isRepeat ? await answer(reads += 1) ?? response : response;
  };
}

test('moving to another Immich and back while the photo is read again cannot mix their answers', async () => {
  for (const onB of ['', 'A lake.']) {
    await withRepo(async (repo) => {
      enrich(repo, 'a1', 'A lake.');
      repo.captionWritebackEnqueue(['a1']);
      let servers;
      const a = versionedImmich({
        version: IMMICH_4,
        onUpdate: ({ method, state }) => {
          if (method !== 'PATCH') return null;
          state.descriptions.a1 = 'My own words';
          return refused();
        },
      });
      const b = versionedImmich({ version: IMMICH_4, descriptions: { a1: onB } });
      servers = twoServers(a, b);
      // The first repeated read fails for a moment. The one that follows the
      // check of the photo list ends with the first address restored.
      onReadsAfterRefusal(a, (read) => {
        if (read === 1) { servers.switchToB(); return new Response('', { status: 404 }); }
        servers.switchToA();
        return null;
      });
      const answerB = b.fetch;
      b.fetch = async (url, options) => {
        const response = await answerB(url, options);
        if (String(url).endsWith('/assets/a1')) servers.switchToA();
        return response;
      };
      await runWorker(repo, servers.client, async () => {
        await until(() => row(repo, 'a1').status !== 'pending');
      });
      assert.deepEqual([row(repo, 'a1').status, a.descriptions.a1], ['skipped', 'My own words']);
      assert.deepEqual([updatesOf(a), b.requests], [['PATCH /assets/a1'], []]);
    });
  }
});

test('a failed repeated read costs no attempt once the key changed or writing was paused or stopped', async () => {
  for (const [status, change, outcome] of [
    [401, (worker) => { worker.immich.apiKey = 'new-key'; }, 'written'],
    [405, (worker) => { worker.config.enrichEnabled = false; }, 'pending'],
    [405, (worker) => { worker.config.captionWriteback = false; }, 'pending'],
    [405, (worker) => { worker.stopped = worker.stop(); }, 'pending'],
  ]) {
    await withRepo(async (repo) => {
      enrich(repo, 'a1', 'A lake.');
      repo.captionWritebackEnqueue(['a1']);
      for (let i = 0; i < 4; i += 1) repo.captionWritebackFailure('a1', 'an earlier failure');
      let refusals = 0;
      const immich = versionedImmich({
        version: IMMICH_4,
        onUpdate: ({ method }) => (method === 'PATCH' && (refusals += 1) === 1 ? refused() : null),
      });
      const worker = service(repo, immich.client);
      immich.client.fetchImpl = (url, options) => immich.fetch(url, options);
      onReadsAfterRefusal(immich, (read) => {
        if (read > 1) return null;
        change(worker);
        return new Response('', { status });
      });
      worker.start();
      try {
        if (outcome === 'written') await until(() => row(repo, 'a1').status !== 'pending');
        else await until(() => refusals === 1 && (worker._wake || !worker._running));
        assert.equal(await (worker.stopped ?? true), true, 'stop does not wait out the pause after an error');
        assert.deepEqual([row(repo, 'a1').status, row(repo, 'a1').attempts], [outcome, 4]);
      } finally { await worker.stop(); }
    });
  }
});

test('a server error on the repeated read keeps the caption queued without a PUT or an attempt', async () => {
  await withRepo(async (repo) => {
    enrich(repo, 'a1', 'A lake.');
    repo.captionWritebackEnqueue(['a1']);
    const immich = versionedImmich({ version: IMMICH_4, onUpdate: refused });
    immich.client.fetchImpl = (url, options) => immich.fetch(url, options);
    onReadsAfterRefusal(immich, () => new Response('', { status: 500 }));
    await runWorker(repo, immich.client, async () => {
      await until(() => row(repo, 'a1').last_error);
    });
    assert.deepEqual(updatesOf(immich), ['PATCH /assets/a1']);
    assert.deepEqual([row(repo, 'a1').status, row(repo, 'a1').attempts], ['pending', 0]);
  });
});
