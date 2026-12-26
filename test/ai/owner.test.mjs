import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireServerOwner } from '../../src/ai/owner.mjs';
import { runBackup } from '../../src/backup.mjs';
import { loadConfig } from '../../src/config.mjs';
import { validateSqlitePersistentState } from '../../src/persistentState.mjs';
import { Repository } from '../../src/enrich/repository.mjs';

const ownerModule = new URL('../../src/ai/owner.mjs', import.meta.url).href;
test('exclusive server ownership blocks other processes, allows repository readers/writes, and releases on crash', { timeout: 10000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-owner-'));
  const path = join(dir, 'enrichment.sqlite');
  let child, owner, repo;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); }
    owner?.close(); repo?.close(); rmSync(dir, { recursive: true, force: true });
  });
  repo = new Repository(path); repo.initSchema();
  child = spawn(process.execPath, ['--input-type=module', '-e', `import {acquireServerOwner} from ${JSON.stringify(ownerModule)};
    const owner=acquireServerOwner(process.argv[1]);process.send('owned');setInterval(()=>{},1000);`, path],
  { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  assert.deepEqual(await once(child, 'message'), ['owned', undefined]);
  assert.throws(() => acquireServerOwner(path), /Another server/);
  const alias = join(dir, 'alias.sqlite'); symlinkSync(path, alias);
  assert.throws(() => acquireServerOwner(alias), /Another server/);
  repo.db.exec('CREATE TABLE owner_test(value TEXT); INSERT INTO owner_test VALUES(\'read-write\')');
  assert.equal(repo.db.prepare('SELECT value FROM owner_test').get().value, 'read-write');
  child.kill('SIGKILL'); await once(child, 'exit');
  owner = acquireServerOwner(path);
  assert.throws(() => acquireServerOwner(path), /Another server/);
});

test('the ownership lock stays separate and exclusive through live database checks and backup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-owner-'));
  const path = join(dir, 'enrichment.sqlite');
  const ownerPath = `${path}.server-owner.sqlite`;
  let owner, repo;
  t.after(() => {
    repo?.close();
    owner?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.throws(() => loadConfig({ DATABASE_PATH: path, FRAME_DB_PATH: ownerPath }), /server ownership lock/);
  owner = acquireServerOwner(path);
  repo = new Repository(path);
  repo.initSchema();
  const result = await runBackup({ backup: { dir: join(dir, 'backups'), keep: 1 } }, {
    targets: [{ role: 'enrichment.sqlite', path, kind: 'sqlite', validate: validateSqlitePersistentState }],
  });
  assert.deepEqual(result.missing, []);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { acquireServerOwner } from ${JSON.stringify(ownerModule)};
    assert.throws(() => acquireServerOwner(process.argv[1]), /Another server/);
  `, path]);
});

test('a restored ownership link cannot put the exclusive lock on the Enrich database', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'enrichment.sqlite');
  new Repository(path).close();
  symlinkSync(path, `${path}.server-owner.sqlite`);
  assert.throws(() => acquireServerOwner(path), /Unsafe SQLite path/);
});
