import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';

import { backupTargets, runBackup } from '../src/backup.mjs';
import { loadConfig } from '../src/config.mjs';
import { Repository } from '../src/enrich/repository.mjs';
import { createFrameLedger } from '../src/frame/ledger.mjs';
import { InsightsRepository } from '../src/insights/repository.mjs';
import { PersistentStateGuard } from '../src/persistentState.mjs';
import { createVoiceMetrics } from '../src/voice/metrics.mjs';

function checkLocks(stage, paths) {
  // SQLite's own bookkeeping cannot see a stray close. On Linux also check
  // the kernel's actual locks, including the independent SHM lock.
  if (process.platform === 'linux') {
    const locks = readFileSync('/proc/locks', 'utf8').split('\n')
      .map(line => line.trim().split(/\s+/))
      .filter(fields => fields[1] === 'POSIX' && fields[4] === String(process.pid));
    for (const path of paths.flatMap(path => [path, path + '-shm'])) {
      const { ino } = statSync(path, { bigint: true });
      assert.ok(locks.some(fields => fields[5].endsWith(`:${ino}`)), `${stage}: missing lock on ${path}`);
    }
  }

  // A read-write connection in another process must not mistake itself
  // for the last user and remove either sidecar on close.
  const sidecars = paths.flatMap(path => [path + '-wal', path + '-shm']);
  const identities = () => sidecars.map(path => statSync(path, { bigint: true, throwIfNoEntry: false })?.ino);
  const before = identities();
  assert.ok(before.every(ino => ino !== undefined), `${stage}: missing sidecar before probe`);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    for (const path of process.argv.slice(1)) {
      const db = new DatabaseSync(path);
      db.prepare('SELECT count(*) FROM sqlite_master').get();
      db.close();
    }
  `, ...paths]);
  assert.deepEqual(identities(), before, `${stage}: another connection removed or replaced a sidecar`);
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-locks-'));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, stores };
}

function enrich(path) {
  const repo = new Repository(path);
  repo.initSchema();
  return repo;
}

for (const [name, open] of [
  ['Enrich', enrich],
  ['Frame ledger', dbPath => createFrameLedger({ dbPath })],
  ['Voice', dbPath => createVoiceMetrics({ dbPath })],
  ['Insights', path => new InsightsRepository(path)],
]) {
  test(`${name} keeps private SQLite files and locks on first write and restart`, t => {
    const { dir, stores } = fixture(t);
    const path = join(dir, 'fixture.db');
    for (const stage of ['fresh', 'restart']) {
      if (stage === 'restart') {
        // A clean database restored with empty sidecars and wider modes.
        for (const suffix of ['-wal', '-shm']) writeFileSync(path + suffix, '');
        for (const suffix of ['', '-wal', '-shm']) chmodSync(path + suffix, 0o644);
      }
      const store = open(path);
      stores.push(store);
      assert.notEqual(store.available, false);
      for (const suffix of ['', '-wal', '-shm']) {
        assert.equal(statSync(path + suffix).mode & 0o777, 0o600);
      }
      checkLocks(`${name} ${stage}`, [path]);
      stores.pop().close();
    }
  });
}

test('shared Frame and Voice, inventory seal and live backups keep locks with a worker reader', async t => {
  const { dir, stores } = fixture(t);
  const config = loadConfig({
    DATABASE_PATH: join(dir, 'enrichment.sqlite'),
    FRAME_DB_PATH: join(dir, 'frame.db'),
    INSIGHTS_DB_PATH: join(dir, 'insights.sqlite'),
    SETTINGS_PATH: join(dir, 'settings.json'),
    ALBUMS_DATA_FILE: join(dir, 'smart-albums.json'),
    WAKE_WORD_MODELS_DIR: join(dir, 'wake-word-models'),
    BACKUP_DIR_DEFAULT: join(dir, 'backups'),
  });
  const targets = backupTargets(config);
  const paths = targets.filter(target => target.kind === 'sqlite').map(target => target.path);
  const guard = new PersistentStateGuard({ ...config.persistentState, targets });
  guard.preflight();
  writeFileSync(config.settingsPath, '{"version":1}');
  writeFileSync(config.albums.dataFile, '{"version":1,"jobs":[]}');
  mkdirSync(join(config.wakeWordModelsDir, 'models'), { recursive: true });
  writeFileSync(join(config.wakeWordModelsDir, 'registry.json'), '{"version":1,"models":[]}');

  const repo = enrich(config.databasePath);
  stores.push(repo, new InsightsRepository(config.insights.dbPath));
  const dbPath = config.frame.dbPath;
  stores.push(createFrameLedger({ dbPath }));
  checkLocks('ledger', [dbPath]);
  stores.push(createVoiceMetrics({ dbPath }));
  checkLocks('shared connection', paths);
  guard.seal();
  checkLocks('inventory seal', paths);

  // Hold a real read transaction across source validation and backup without
  // depending on how quickly a particular background job finishes.
  const reader = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData, { readOnly: true });
    db.exec('BEGIN; SELECT count(*) FROM sqlite_master');
    parentPort.once('message', () => db.close());
    parentPort.postMessage('ready');
  `, { eval: true, workerData: config.databasePath });
  try {
    await once(reader, 'message');
    const snapshot = await runBackup(config);
    assert.deepEqual(snapshot.missing, []);
    checkLocks('online backup', paths);
    const copy = repo.backupTo(join(dir, 'copy.sqlite'));
    assert.equal(statSync(copy).mode & 0o777, 0o600);
    assert.throws(() => repo.backupTo(copy), { code: 'EEXIST' });
    checkLocks('repository backup', [config.databasePath]);
  } finally {
    if (reader.threadId !== -1) {
      const exit = once(reader, 'exit');
      reader.postMessage('close');
      await exit;
    }
  }
  checkLocks('worker exit', paths);
});
