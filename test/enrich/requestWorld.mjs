// A made-up provider, library and clock around the real job runner, scheduler
// and connection record. Tests answer each request by hand, in any order.
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AiConnections } from '../../src/ai/connections.mjs';
import { AiRequestScheduler } from '../../src/ai/scheduler.mjs';
import { EnrichJobRunner } from '../../src/enrich/jobRunner.mjs';
import { Repository } from '../../src/enrich/repository.mjs';
import { ImmichClient } from '../../src/immich.mjs';
import { loadV1Taxonomy, REPO_ROOT, sampleOutput } from './helpers.mjs';

export const START = 1_800_000_000_000;
const MiB = 1024 * 1024;
const taxonomy = loadV1Taxonomy();
export const settle = async (turns = 30) => { for (let i = 0; i < turns; i++) await tick(); };
export const photoIds = count => Array.from({ length: count }, (_, i) => `p${String(i + 1).padStart(3, '0')}`);

export async function requestWorld({ limit, photos = 12, provider: extra = {}, config: settings = {}, immich: library = {},
  dir = null, now = START } = {}, body) {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now });
  const folder = dir ?? mkdtempSync(join(tmpdir(), 'pictaria-requests-'));
  const repo = new Repository(join(folder, 'enrichment.sqlite'));
  repo.initSchema();
  const scheduler = new AiRequestScheduler({ now: () => Date.now() });
  const sent = [];
  const world = { repo, scheduler, sent, folder, downloads: 0, peakDownloads: 0, download: null, ignoreAbort: false, peak: 0 };
  const inFlight = () => sent.filter(request => !request.closed).length;

  const fetchImpl = (_url, options) => new Promise((resolve, reject) => {
    const close = work => (...args) => { if (request.closed) return; request.closed = true; work(...args); };
    const request = {
      closed: false, at: Date.now(),
      // Which photo this request carries: the made-up image is its ID. Tests
      // with large images do not ask.
      photo: options.body.length > MiB ? null
        : world.ids.find(id => options.body.includes(Buffer.from(`image-of-${id}`).toString('base64'))),
      ok: close((output = sampleOutput()) => resolve({ ok: true, status: 200,
        json: async () => ({ choices: [{ message: { content: JSON.stringify(output) } }] }) })),
      fail: close((status, retryAfter = null) => resolve({ ok: false, status,
        headers: new Headers(retryAfter === null ? {} : { 'Retry-After': String(retryAfter) }), text: async () => 'made-up failure' })),
      // An error status whose text comes later, with the returned function.
      failSlowly: (status, retryAfter = null) => {
        const body = Promise.withResolvers();
        resolve({ ok: false, status, headers: new Headers(retryAfter === null ? {} : { 'Retry-After': String(retryAfter) }), text: () => body.promise });
        return close(() => body.resolve('made-up failure'));
      },
      lose: close(() => reject(new Error('connect ECONNREFUSED'))),
      abort: close(() => reject(new Error('aborted'))),
    };
    options.signal?.addEventListener('abort', () => { if (!world.ignoreAbort) request.abort(); }, { once: true });
    sent.push(request);
    world.peak = Math.max(world.peak, inFlight());
  });
  const provider = { modelName: 'made-up-model', baseUrl: 'http://model.test:8000/v1', apiKey: 'made-up-key', fetchImpl,
    ...(limit === undefined ? {} : { requestLimit: limit }), ...extra };
  const config = { promptsDir: join(REPO_ROOT, 'prompts'), promptVersion: 'v1', promptOverrides: {}, defaultProvider: 'openai_compatible',
    imageSource: 'preview', maxFailuresPerAsset: 2, enrichEnabled: true, providers: { openai_compatible: provider }, ...settings };
  const connections = new AiConnections({ limits: repo.aiLimits, scheduler, getConfig: () => config });
  const image = async (id, options = {}) => {
    world.peakDownloads = Math.max(world.peakDownloads, ++world.downloads);
    try { return await world.download?.(id, options) ?? { data: Buffer.from(`image-of-${id}`), contentType: 'image/jpeg' }; }
    finally { world.downloads--; }
  };
  const immich = library instanceof ImmichClient ? library : { getAsset: async id => ({ id, originalPath: `${id}.jpg` }),
    getAssetThumbnail: (id, _size, options) => image(id, options), getAssetOriginal: (id, options) => image(id, options), ...library };
  const runner = new EnrichJobRunner({ repo, immich, taxonomy, config, aiScheduler: scheduler, aiConnections: connections });
  const one = (sql, ...args) => repo.db.prepare(sql).get(...args);
  Object.assign(world, { config, provider: { providerName: 'openai_compatible', ...provider }, connections, runner, inFlight, ids: photoIds(photos),
    open: () => sent.filter(request => !request.closed),
    connection: () => { const row = one('SELECT state,reason,retry_at,token FROM curate_ai_backends');
      return row && { state: row.state, reason: row.reason, wait: row.retry_at === null ? null : row.retry_at - Date.now(), held: row.token !== null }; },
    results: () => Object.fromEntries(repo.db.prepare('SELECT status, COUNT(*) AS n FROM processing_runs GROUP BY status').all().map(row => [row.status, row.n])),
    strikes: () => one("SELECT COUNT(*) AS n FROM processing_runs WHERE status='failed'").n,
    twice: () => one("SELECT COUNT(*) AS n FROM (SELECT asset_id FROM processing_runs WHERE status='succeeded' GROUP BY asset_id HAVING COUNT(*)>1)").n,
    history: () => repo.db.prepare('SELECT status,error,counters_json FROM job_runs ORDER BY id').all(),
    log: () => runner.status().log.map(line => line.replace(/^\d\d:\d\d:\d\d /, '')),
    async advance(ms) { for (let left = ms; left > 0; left -= 250) { mock.timers.tick(Math.min(250, left)); await settle(3); } },
    async start(options = {}) { runner.start({ assetIds: world.ids, sendToCurate: false, ...options }); await settle(); },
    // The first photo goes alone. Its answer opens the other places.
    async ramp() { await world.start(); sent.at(-1).ok(); await settle(); return world.open(); },
    async finish() {
      for (let i = 0; i < 4000 && runner.isRunning(); i++) {
        for (const request of world.open()) request.ok();
        await settle(12);
        if (runner.isRunning() && !world.inFlight()) await world.advance(1000);
      }
    },
    // A provider with a fixed time per answer. `refuse` decides per request.
    async serve({ seconds = 10, refuse = () => false, until = () => false } = {}) {
      const busy = world.busy ??= new Map(), seen = world.seen ??= new Set();
      for (let i = 0; i < 20_000 && runner.isRunning() && !until(); i++) {
        for (const [request, at] of [...busy]) if (request.closed || Date.now() >= at) { busy.delete(request); request.ok(); }
        for (const request of sent) if (!seen.has(request)) {
          seen.add(request);
          if (refuse(request, busy.size)) request.fail(429); else busy.set(request, Date.now() + seconds * 1000);
        }
        await settle(8);
        const { state } = world.connection() ?? {};
        if (state === 'cooldown' && world.lastState !== state) world.waits = (world.waits ?? 0) + 1;
        world.lastState = state;
        if (runner.isRunning() && !until()) await world.advance(1000);
      }
    },
  });
  try { return await body(world); }
  finally {
    world.ignoreAbort = false;
    runner.cancel();
    for (const request of world.open()) request.abort();
    await settle();
    void scheduler.stop(1); void connections.stop(1);
    await settle(5); mock.timers.tick(5); await settle(5);
    mock.timers.reset();
    repo.close();
    if (!dir) rmSync(folder, { recursive: true, force: true });
  }
}

// A real process with requests open, ended with SIGKILL. `scene` names one of
// the situations below. Returns the folder and what was true at the end.
const scenes = {
  // A one-hour wait and, for the second scene, a rejected key are stored while
  // other requests are still open.
  async wait(world) { const [first] = await world.ramp(); first.fail(429, 3600); await settle(); },
  async key(world) { const [first, second] = await world.ramp(); first.fail(429, 3600); await settle(); second.fail(401); await settle(); },
  async open(world) { await world.ramp(); },
  // The provider allows one at a time, so the run has stepped down.
  async steppedDown(world) {
    await world.start();
    await world.serve({ refuse: (_request, busy) => busy >= 1, until: () => world.runner.status().aiRequests?.steppedDown && world.inFlight() === 1 });
  },
};
export async function killedRun(t, scene, { limit, photos }) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-killed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const child = fork(fileURLToPath(import.meta.url), ['hold', scene, String(limit), String(photos), dir], { execArgv: [] });
  const [seen] = await Promise.race([once(child, 'message'), once(child, 'exit').then(([code]) => { throw new Error(`The held run ended early (${code}).`); })]);
  child.kill('SIGKILL');
  await once(child, 'exit');
  return { dir, ...seen };
}
if (process.argv[2] === 'hold' && process.send) {
  const [, , , scene, limit, photos, dir] = process.argv;
  await requestWorld({ limit: Number(limit), photos: Number(photos), dir }, async world => {
    await scenes[scene](world);
    process.send({ now: Date.now(), results: world.results(), connection: world.connection(), open: world.inFlight() });
    await once(process, 'message'); // never comes: the test kills this process
  });
}
