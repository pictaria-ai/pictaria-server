import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { backupTargets, runBackup } from '../../src/backup.mjs';
import { loadConfig } from '../../src/config.mjs';
import { runBatch } from '../../src/enrich/runner.mjs';
import { createProvider } from '../../src/enrich/providers.mjs';
import { captureRunConfiguration } from '../../src/enrich/runConfiguration.mjs';
import { TO_SCHEMA_23, sampleOutput } from '../enrich/helpers.mjs';
import { EnrichmentProfiles } from '../../src/enrich/profiles.mjs';
import { Repository } from '../../src/enrich/repository.mjs';
import { createFrameLedger } from '../../src/frame/ledger.mjs';
import { getUserVersion } from '../../src/migrations.mjs';
import {
  PROTECTED_PERSISTENT_ROLES,
  PersistentStateGuard,
  RECOMPUTABLE_PERSISTENT_ROLES,
} from '../../src/persistentState.mjs';
import { SettingsStore } from '../../src/settings.mjs';
import { InsightsRepository } from '../../src/insights/repository.mjs';
import { createVoiceMetrics } from '../../src/voice/metrics.mjs';
import { WakeWordModelStore } from '../../src/wakeword/store.mjs';
import { PERSISTENT_STATE_VERSION, preparePersistentStateUpgrade } from '../../src/upgradeSafety.mjs';
import { loadOrCreateSessionSecret } from '../../src/sessionTokens.mjs';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'upgrades');
const WHOLE_INSTALL_FIXTURE = join(FIXTURES, 'whole-install-v1');

test('a complete legacy installation upgrades, restarts, backs up, and restores without data loss', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pictaria-whole-upgrade-'));
  try {
    const sourceRoot = join(workspace, 'source');
    materializeLegacyInstallation(sourceRoot);
    const sourceConfig = fixtureConfig(sourceRoot);

    const first = await openInstallation(sourceConfig, 'initialize');
    assert.deepEqual(first.enrichmentMigration.applied, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 23, 24]);
    await assertRepresentativeState(first, sourceConfig);

    const migratedDefault = first.profiles.activeProfile();
    assert.equal(migratedDefault.systemPrompt, sourceConfig.promptOverrides?.systemPrompt || first.profiles.builtin().systemPrompt);
    const travel = first.profiles.create({ ...migratedDefault, name: 'Fixture travel', systemPrompt: 'Travel fixture prompt' });
    first.enrichment.queueAdd({ title: 'Active profile fixture', filters: { city: 'Fixture City' } });
    first.profiles.update(travel.id, { ...travel, name: 'Renamed travel', expectedRevisionId: travel.revisionId });
    first.profiles.setActive(travel.id);
    const selected = first.profiles.resolve();
    const provider = createProvider('local_lmstudio', { modelName: 'fixture-model', fetchImpl: async () =>
      Response.json({ choices: [{ message: { content: JSON.stringify(sampleOutput()) } }] }) });
    const configuration = captureRunConfiguration({ provider, taxonomy: selected.taxonomy,
      systemPrompt: selected.systemPrompt, userTemplate: selected.userTemplate, profile: selected.attribution });
    await runBatch({ repo: first.enrichment, provider, configuration, assetIds: ['timing-fixture'],
      immich: { getAsset: async id => ({ id }), getAssetThumbnail: async () => ({ data: Buffer.from('fixture'), contentType: 'image/jpeg' }) } });
    const timingRun = first.enrichment.timings.runs().items[0];
    assert.equal(timingRun.configuration_id, configuration.id);
    assert.equal(first.enrichment.configurationProfile(configuration.id).revisionId, selected.revisionId);
    const photo = first.enrichment.timings.photos(timingRun.id).items[0];
    assert.equal(first.enrichment.timings.attempts(photo.id).items[0].outcome, 'accepted');

    const ticket = first.enrichment.aiLimits.startProvider('e'.repeat(64));
    first.enrichment.aiLimits.finish(ticket, new Error('Synthetic transport fault'));

    // New automatic tag-sync intent and its retry state survive restart and
    // the real online-backup / clean-volume restore path below.
    const syncRun = first.enrichment.db.prepare("SELECT MAX(id) id FROM processing_runs WHERE asset_id='timing-fixture' AND status='succeeded'").get();
    first.enrichment.aiTagSync.enqueue('timing-fixture', syncRun.id);
    first.enrichment.aiTagSync.defer('Synthetic Immich outage', 2000000000000);

    // New provider settings survive the same real backup/restore path. The
    // synthetic key is stored only in private state, never the settings API.
    first.settings.update({ enrich: { anthropicApiKey: 'synthetic-credential', anthropicModel: 'claude-sonnet-5-5' },
      curate: { refereeProvider: 'cloud_anthropic' }, voice: { proseProvider: 'cloud_anthropic' } });
    assert.doesNotMatch(JSON.stringify(first.settings.describe()), /synthetic-credential/);
    const migratedSettings = readFileSync(sourceConfig.settingsPath, 'utf8');
    const firstSnapshot = semanticSnapshot(first);
    closeInstallation(first);

    // A normal restart verifies the new inventory and performs no migration
    // work or duplicate seeding. Current-version settings are not rewritten.
    const second = await openInstallation(sourceConfig, 'verify');
    assert.deepEqual(second.enrichmentMigration.applied, []);
    assert.equal(readFileSync(sourceConfig.settingsPath, 'utf8'), migratedSettings);
    assert.deepEqual(semanticSnapshot(second), firstSnapshot);

    // Back up while every production store is open, just like the live
    // server's scheduled/manual backup path.
    const backup = await runBackup(sourceConfig, {
      now: new Date('2026-08-07T12:34:00Z'),
    });
    assert.equal(backup.complete, true);
    assert.deepEqual(backup.missing, []);
    assert.deepEqual(
      backup.files.map((file) => file.name).sort(),
      [
        ...PROTECTED_PERSISTENT_ROLES,
        ...RECOMPUTABLE_PERSISTENT_ROLES,
        'persistent-state.json',
      ].sort(),
    );
    closeInstallation(second);

    // Restore only the snapshot's semantic roles into a clean volume. The
    // marker is deliberately not backed up; the restored inventory is enough
    // to verify the volume, and seal() recreates the local marker.
    const restoredRoot = join(workspace, 'restored');
    const restoredConfig = fixtureConfig(restoredRoot);
    restoreSnapshot(backup.dir, restoredConfig);
    const restored = await openInstallation(restoredConfig, 'verify');
    assert.equal(restoredConfig.providers.cloud_anthropic.apiKey, 'synthetic-credential');
    assert.equal(restoredConfig.providers.cloud_anthropic.modelName, 'claude-sonnet-5-5');
    assert.equal(restoredConfig.curateRefereeProvider, 'cloud_anthropic');
    assert.equal(restoredConfig.voice.proseProvider, 'cloud_anthropic');
    assert.deepEqual(restored.enrichmentMigration.applied, []);
    assert.deepEqual(semanticSnapshot(restored), firstSnapshot);
    await assertRepresentativeState(restored, restoredConfig);
    closeInstallation(restored);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});


test('contract 10 upgrade snapshots queue pins before clearing them and retains the active choice', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pictaria-profile-upgrade-'));
  try {
    const config = fixtureConfig(join(workspace, 'source'));
    materializeLegacyInstallation(join(workspace, 'source'));
    const preview = await openInstallation(config, 'initialize');
    const initial = preview.profiles.activeProfile();
    const travel = preview.profiles.create({ ...initial, name: 'Travel preview' });
    preview.profiles.setActive(travel.id);
    preview.enrichment.queueAdd({ title: 'Preview photos', filters: { city: 'Fixture City' } });
    preview.enrichment.db.prepare('UPDATE enrich_queue SET profile_revision_id = ?').run(initial.revisionId);
    const before = semanticSnapshot(preview);
    closeInstallation(preview);
    // Contract 10 used the same schema, but persisted a separate default and queue pins.
    const inventory = JSON.parse(readFileSync(config.persistentState.inventoryPath, 'utf8'));
    inventory.upgrade.stateVersion = 10;
    writeFileSync(config.persistentState.inventoryPath, JSON.stringify(inventory));

    const upgraded = await openInstallation(config, 'verify');
    assert.equal(upgraded.inventory.upgrade.stateVersion, 31);
    assert.deepEqual(semanticSnapshot(upgraded), before);
    assert.equal(upgraded.profiles.activeProfile().id, travel.id);
    assert.equal(upgraded.enrichment.db.prepare('SELECT COUNT(*) AS n FROM enrich_queue WHERE profile_revision_id IS NOT NULL').get().n, 0);
    const snapshotDir = join(config.backup.dir, upgraded.inventory.upgrade.recoveryPoint.snapshotName);
    closeInstallation(upgraded);

    // Restoring the pre-upgrade snapshot recovers the exact old queue references
    // and version metadata, so rollback can use the matching older server.
    const restoredConfig = fixtureConfig(join(workspace, 'restored'));
    restoreSnapshot(snapshotDir, restoredConfig);
    const restoredInventory = JSON.parse(readFileSync(restoredConfig.persistentState.inventoryPath, 'utf8'));
    assert.equal(restoredInventory.upgrade.stateVersion, 10);
    const restoredDb = new DatabaseSync(restoredConfig.databasePath);
    try {
      const pins = restoredDb.prepare('SELECT profile_revision_id FROM enrich_queue').all();
      assert.ok(pins.length > 0);
      assert.ok(pins.every(row => row.profile_revision_id === initial.revisionId));
      assert.equal(restoredDb.prepare('SELECT id FROM enrich_profiles WHERE is_default = 1').get().id, travel.id);
    } finally { restoredDb.close(); }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

function fixtureConfig(root) {
  return loadConfig({
    DATABASE_PATH: join(root, 'enrichment.sqlite'),
    SETTINGS_PATH: join(root, 'settings.json'),
    ALBUMS_DATA_FILE: join(root, 'smart-albums.json'),
    FRAME_DB_PATH: join(root, 'frame.db'),
    INSIGHTS_DB_PATH: join(root, 'insights.sqlite'),
    WAKE_WORD_MODELS_DIR: join(root, 'wake-word-models'),
    BACKUP_DIR_DEFAULT: join(root, 'backups'),
  });
}

function materializeLegacyInstallation(root) {
  mkdirSync(root, { recursive: true });
  cpSync(join(FIXTURES, 'settings-v1-legacy.json'), join(root, 'settings.json'));
  cpSync(join(WHOLE_INSTALL_FIXTURE, 'smart-albums-v1.json'), join(root, 'smart-albums.json'));
  cpSync(join(WHOLE_INSTALL_FIXTURE, 'wake-word-models-v1'), join(root, 'wake-word-models'), { recursive: true });
  createDatabaseFromSql(join(root, 'enrichment.sqlite'), join(WHOLE_INSTALL_FIXTURE, 'enrichment-v0.sql'));
  createDatabaseFromSql(join(root, 'frame.db'), join(WHOLE_INSTALL_FIXTURE, 'frame-v0.sql'));
  createDatabaseFromSql(join(root, 'insights.sqlite'), join(WHOLE_INSTALL_FIXTURE, 'insights-v0.sql'));
}

function createDatabaseFromSql(databasePath, fixturePath) {
  mkdirSync(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(readFileSync(fixturePath, 'utf8'));
  } finally {
    database.close();
  }
}

test('contract 14 upgrade snapshots schema 11 before tag sync and does not backfill old photos', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pictaria-ai-sync-recovery-'));
  try {
    const root = join(workspace, 'source'); materializeLegacyInstallation(root);
    const config = fixtureConfig(root); const installed = await openInstallation(config, 'initialize');
    installed.enrichment.db.exec('DROP TABLE ai_tag_sync; DROP TABLE ai_tag_sync_state; PRAGMA user_version = 11;');
    closeInstallation(installed);
    const inventory = JSON.parse(readFileSync(config.persistentState.inventoryPath, 'utf8'));
    inventory.upgrade.stateVersion = 14; writeFileSync(config.persistentState.inventoryPath, JSON.stringify(inventory));
    const upgraded = await openInstallation(config, 'verify');
    assert.deepEqual(upgraded.enrichmentMigration.applied, [12, 23, 24]);
    assert.equal(upgraded.enrichment.aiTagSync.status().pending, 0);
    const snapshotDir = join(config.backup.dir, upgraded.inventory.upgrade.recoveryPoint.snapshotName);
    const snapshot = new DatabaseSync(join(snapshotDir, 'enrichment.sqlite'), { readOnly: true });
    try {
      assert.equal(getUserVersion(snapshot), 11);
      assert.equal(snapshot.prepare("SELECT name FROM sqlite_master WHERE name='ai_tag_sync'").get(), undefined);
    } finally { snapshot.close(); }
    assert.equal(upgraded.inventory.upgrade.stateVersion, 31);
    closeInstallation(upgraded);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test('contract 13 upgrade snapshots version 6 settings and history before adopting retention settings', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pictaria-retention-recovery-'));
  try {
    const root = join(workspace, 'source'); materializeLegacyInstallation(root);
    const config = fixtureConfig(root);
    const installed = await openInstallation(config, 'initialize');
    installed.enrichment.recordJobRun({ title: 'Retained before upgrade', provider: 'venice', status: 'finished',
      log: ['Original log'], startedAt: '2026-09-01', finishedAt: '2026-09-01' });
    closeInstallation(installed);
    const settings = JSON.parse(readFileSync(config.settingsPath, 'utf8'));
    settings.version = 6; writeFileSync(config.settingsPath, JSON.stringify(settings));
    const inventory = JSON.parse(readFileSync(config.persistentState.inventoryPath, 'utf8'));
    inventory.upgrade.stateVersion = 13; writeFileSync(config.persistentState.inventoryPath, JSON.stringify(inventory));
    const upgraded = await openInstallation(config, 'verify');
    assert.equal(upgraded.inventory.upgrade.stateVersion, 31);
    assert.equal(JSON.parse(readFileSync(config.settingsPath, 'utf8')).version, 13);
    assert.equal(config.enrichHistoryRuns, 100); assert.equal(config.enrichHistoryLogs, 100);
    const snapshotDir = join(config.backup.dir, upgraded.inventory.upgrade.recoveryPoint.snapshotName);
    assert.equal(JSON.parse(readFileSync(join(snapshotDir, 'settings.json'), 'utf8')).version, 6);
    assert.equal(upgraded.enrichment.listJobRuns()[0].title, 'Retained before upgrade');
    closeInstallation(upgraded);
    const restoredConfig = fixtureConfig(join(workspace, 'restored')); restoreSnapshot(snapshotDir, restoredConfig);
    assert.equal(JSON.parse(readFileSync(restoredConfig.settingsPath, 'utf8')).version, 6);
    assert.equal(JSON.parse(readFileSync(restoredConfig.persistentState.inventoryPath, 'utf8')).upgrade.stateVersion, 13);
    const restored = new Repository(restoredConfig.databasePath);
    try { assert.equal(restored.getJobRunLog(restored.listJobRuns()[0].id).log[0], 'Original log'); } finally { restored.close(); }
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test('contract 12 upgrade saves schema-10 history before introducing discovery', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pictaria-discovery-recovery-'));
  try {
    const config = fixtureConfig(join(workspace, 'source')); materializeLegacyInstallation(join(workspace, 'source'));
    const installed = await openInstallation(config, 'initialize');
    installed.enrichment.db.exec(`DROP TABLE enrich_inventory; DROP TABLE enrich_inventory_stage; DROP TABLE enrich_discovery;
      PRAGMA user_version = 10;
      INSERT INTO job_runs(title,provider,status,started_at,finished_at) VALUES('Before discovery','venice','finished','2026-09-01','2026-09-01');`);
    closeInstallation(installed);
    const inventory = JSON.parse(readFileSync(config.persistentState.inventoryPath, 'utf8'));
    inventory.upgrade.stateVersion = 12; writeFileSync(config.persistentState.inventoryPath, JSON.stringify(inventory));
    const upgraded = await openInstallation(config, 'verify');
    assert.deepEqual(upgraded.enrichmentMigration.applied, [11, 12, 23, 24]);
    assert.equal(upgraded.enrichment.listJobRuns()[0].title, 'Before discovery');
    assert.equal(upgraded.enrichment.db.prepare('SELECT COUNT(*) n FROM enrich_inventory').get().n, 0);
    const snapshotPath = join(config.backup.dir, upgraded.inventory.upgrade.recoveryPoint.snapshotName, 'enrichment.sqlite');
    const snapshot = new DatabaseSync(snapshotPath, { readOnly: true });
    assert.equal(getUserVersion(snapshot), 10);
    assert.equal(snapshot.prepare("SELECT name FROM sqlite_master WHERE name='enrich_inventory'").get(), undefined);
    assert.equal(snapshot.prepare('SELECT title FROM job_runs ORDER BY id DESC LIMIT 1').get().title, 'Before discovery');
    snapshot.close(); closeInstallation(upgraded);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test('contract 11 upgrade saves a schema-9 recovery point before introducing timings', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'pictaria-timing-recovery-'));
  try {
    const sourceRoot = join(workspace, 'source'); materializeLegacyInstallation(sourceRoot);
    const config = fixtureConfig(sourceRoot);
    const installed = await openInstallation(config, 'initialize'); closeInstallation(installed);
    // The fixture is the exact schema from the approved PIC-340 merge.
    rmSync(config.databasePath);
    const old = new DatabaseSync(config.databasePath);
    old.exec(readFileSync(join(FIXTURES, 'enrichment-v9.sql'), 'utf8'));
    old.exec("PRAGMA user_version = 9; INSERT INTO job_runs(title, provider, status, started_at, finished_at) VALUES ('Before timing', 'venice', 'finished', '2026-09-01', '2026-09-01');");
    old.close();
    const inventory = JSON.parse(readFileSync(config.persistentState.inventoryPath, 'utf8'));
    inventory.upgrade.stateVersion = 11; writeFileSync(config.persistentState.inventoryPath, JSON.stringify(inventory));
    const upgraded = await openInstallation(config, 'verify');
    assert.deepEqual(upgraded.enrichmentMigration.applied, [10, 11, 12, 23, 24]);
    assert.equal(upgraded.enrichment.listJobRuns()[0].timingRunId, null);
    const snapshotDir = join(config.backup.dir, upgraded.inventory.upgrade.recoveryPoint.snapshotName);
    closeInstallation(upgraded);
    const restoredConfig = fixtureConfig(join(workspace, 'restored')); restoreSnapshot(snapshotDir, restoredConfig);
    assert.equal(JSON.parse(readFileSync(restoredConfig.persistentState.inventoryPath, 'utf8')).upgrade.stateVersion, 11);
    const restored = new DatabaseSync(restoredConfig.databasePath);
    try {
      assert.equal(getUserVersion(restored), 9);
      assert.equal(restored.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'enrich_timing_runs'").get().n, 0);
      assert.equal(restored.prepare('SELECT title FROM job_runs').get().title, 'Before timing');
    } finally { restored.close(); }
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

async function openInstallation(config, expectedMode) {
  const guard = new PersistentStateGuard({
    inventoryPath: config.persistentState.inventoryPath,
    markerPath: config.persistentState.markerPath,
    legacySettingsMarkerPath: config.persistentState.legacySettingsMarkerPath,
    targets: backupTargets(config),
    now: () => new Date('2026-08-07T12:00:00Z'),
  });
  assert.deepEqual(guard.preflight(), { mode: expectedMode, missingRoles: [] });
  await preparePersistentStateUpgrade({
    guard,
    config,
    currentServerVersion: '1.0.0-fixture',
  });

  const settings = new SettingsStore({ filePath: config.settingsPath, config, env: {} }).load();
  const enrichment = new Repository(config.databasePath);
  const enrichmentMigration = enrichment.initSchema();
  enrichment.timings.interrupt();
  enrichment.setHistoryRetention({ runs: config.enrichHistoryRuns, logs: config.enrichHistoryLogs });
  const profiles = new EnrichmentProfiles({ repo: enrichment, config });
  profiles.initialize();
  const albums = new SmartAlbumStore(config.albums.dataFile, {
    installationSecret: loadOrCreateSessionSecret(config.sessionSecretPath),
  });
  await albums.load();
  const frameLedger = createFrameLedger({ dbPath: config.frame.dbPath, logger: { warn() {} } });
  const voiceMetrics = createVoiceMetrics({ dbPath: config.frame.dbPath, logger: { warn() {} } });
  const wakeWords = new WakeWordModelStore(config.wakeWordModelsDir);
  await wakeWords.load();
  const insights = new InsightsRepository(config.insights.dbPath);
  const inventory = guard.seal({
    successfulStateVersion: PERSISTENT_STATE_VERSION,
    successfulServerVersion: '1.0.0-fixture',
  });

  return {
    settings,
    enrichment,
    enrichmentMigration,
    profiles,
    albums,
    frameLedger,
    voiceMetrics,
    wakeWords,
    insights,
    inventory,
  };
}

function closeInstallation(installation) {
  installation.enrichment.close();
  installation.frameLedger.close();
  installation.voiceMetrics.close();
  installation.insights.close();
}

function semanticSnapshot(installation) {
  const run = installation.enrichment.db
    .prepare("SELECT id, asset_id, status FROM processing_runs WHERE asset_id = 'fixture-asset-1'")
    .get();
  const latest = installation.enrichment.db
    .prepare("SELECT run_id, short_caption, frame_score FROM latest_success WHERE asset_id = 'fixture-asset-1'")
    .get();
  const insight = installation.insights.db
    .prepare("SELECT id, city, country FROM swept_assets WHERE id = 'fixture-asset-1'")
    .get();

  return {
    timingRuns: installation.enrichment.db.prepare('SELECT * FROM enrich_timing_runs ORDER BY id').all(),
    photoTimings: installation.enrichment.db.prepare('SELECT * FROM enrich_photo_executions ORDER BY id').all(),
    providerAttempts: installation.enrichment.db.prepare('SELECT * FROM enrich_provider_attempts ORDER BY id').all(),
    profiles: installation.profiles.list(),
    profileRevisions: installation.enrichment.db.prepare('SELECT * FROM enrich_profile_revisions ORDER BY id').all(),
    queue: installation.enrichment.queuePage().items,
    settingsVersion: JSON.parse(readFileSync(installation.settings.filePath, 'utf8')).version,
    enrichmentVersion: getUserVersion(installation.enrichment.db),
    curateAiBackends: installation.enrichment.db.prepare('SELECT * FROM curate_ai_backends ORDER BY backend_key').all(),
    aiTagSync: installation.enrichment.db.prepare('SELECT * FROM ai_tag_sync ORDER BY asset_id').all(),
    aiTagSyncState: installation.enrichment.aiTagSync.status(),
    assetCount: installation.enrichment.db.prepare('SELECT COUNT(*) AS n FROM assets').get().n,
    tagCount: installation.enrichment.db.prepare('SELECT COUNT(*) AS n FROM asset_tags').get().n,
    overrideCount: installation.enrichment.db.prepare('SELECT COUNT(*) AS n FROM manual_overrides').get().n,
    syncJobCount: installation.enrichment.db.prepare('SELECT COUNT(*) AS n FROM pending_sync_jobs').get().n,
    run,
    latest,
    display: installation.frameLedger.getDisplayStats(['fixture-asset-1'])['fixture-asset-1'],
    voice: installation.voiceMetrics.summary(),
    insightVersion: getUserVersion(installation.insights.db),
    insight,
    protectedRoles: installation.inventory.protectedRoles,
    recomputableRoles: installation.inventory.recomputableRoles,
  };
}

async function assertRepresentativeState(installation, config) {
  assert.equal(config.immichBaseUrl, 'http://immich.example:2283');
  assert.equal(config.voice.openAiApiKey, 'fixture-openai-key');
  assert.equal(config.voice.askMaxOutputTokens, 750);
  assert.equal(installation.settings.describe().server.openAiApiKey.value, '');

  const run = installation.enrichment.db
    .prepare("SELECT id FROM processing_runs WHERE asset_id = 'fixture-asset-1'")
    .get();
  const latest = installation.enrichment.db
    .prepare("SELECT run_id, short_caption, frame_score FROM latest_success WHERE asset_id = 'fixture-asset-1'")
    .get();
  assert.equal(latest.run_id, run.id);
  assert.equal(latest.short_caption, 'red barn');
  assert.equal(latest.frame_score, 0.82);
  assert.equal(
    installation.enrichment.db.prepare("SELECT source FROM review_list WHERE asset_id = 'fixture-asset-1'").get().source,
    'migration',
  );
  assert.equal(
    installation.enrichment.db.prepare("SELECT dead_at FROM pending_sync_jobs WHERE id = 1").get().dead_at,
    null,
  );
  assert.equal(
    installation.enrichment.db.prepare("SELECT subject_group FROM referee_picks WHERE asset_id = 'fixture-asset-1'").get().subject_group,
    null,
  );

  assert.deepEqual(installation.frameLedger.getDisplayStats(['fixture-asset-1']), {
    'fixture-asset-1': {
      displayCount: 3,
      lastShownAt: '2024-01-03T10:00:00Z',
    },
  });
  assert.equal(installation.voiceMetrics.summary().totalUses, 7);
  assert.deepEqual(installation.voiceMetrics.summary().devices, [{
    deviceId: '',
    uses: 7,
    lastUsedAt: '2024-01-03T10:05:00Z',
  }]);

  const jobs = await installation.albums.listJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].id, 'fixture-album-job');
  assert.equal(jobs[0].albumName, 'Synthetic favorites');
  assert.equal(jobs[0].enabled, false);
  assert.equal(jobs[0].scheduleQuarantined, true);

  const models = await installation.wakeWords.listModels();
  assert.equal(models.length, 1);
  assert.equal(models[0].phrase, 'Hey fixture');
  assert.equal(models[0].available, true);
  const model = await installation.wakeWords.readModel(models[0].id);
  assert.equal(model.bytes.toString('utf8'), 'PICTARIA SYNTHETIC INERT WAKE MODEL FIXTURE\n');

  assert.equal(getUserVersion(installation.insights.db), 1);
  const insight = installation.insights.db
    .prepare("SELECT city, country, day, lat, lon FROM swept_assets WHERE id = 'fixture-asset-1'")
    .get();
  assert.deepEqual({ ...insight }, {
    city: 'Fixture City',
    country: 'Example Country',
    day: null,
    lat: null,
    lon: null,
  });
}

function restoreSnapshot(snapshotDir, restoredConfig) {
  for (const target of backupTargets(restoredConfig)) {
    const source = join(snapshotDir, target.role);
    mkdirSync(dirname(target.path), { recursive: true });
    cpSync(source, target.path, { recursive: target.kind === 'directory' });
  }
  // A restore should not depend on leftover WAL sidecars from the source
  // volume. The online backup outputs are standalone database files.
  for (const target of backupTargets(restoredConfig).filter(({ kind }) => kind === 'sqlite')) {
    for (const suffix of ['-wal', '-shm']) {
      rmSync(`${target.path}${suffix}`, { force: true });
    }
  }
}

// Keep the saved contracts independent from the current schema builder.
const CUT = join(FIXTURES, 'curate-cut');
const SHARED_TABLES = ['decision_intents', 'decision_operations', 'decision_operation_members',
  'decision_sync_links', 'decision_meta', 'decision_availability', 'curate_ai_backends'];
const SHARED_TRIGGERS = ['decision_sync_cleanup', 'decision_availability_cleanup', 'fill_queue_owner'];

function materializeSealedInstallation(root, version) {
  mkdirSync(root, { recursive: true });
  for (const file of ['settings', 'persistent-state']) {
    cpSync(join(CUT, `${file}-v${version}.json`), join(root, file + '.json'));
  }
  cpSync(join(CUT, 'smart-albums.json'), join(root, 'smart-albums.json'));
  cpSync(join(WHOLE_INSTALL_FIXTURE, 'wake-word-models-v1'), join(root, 'wake-word-models'), { recursive: true });
  createDatabaseFromSql(join(root, 'enrichment.sqlite'), join(CUT, `enrichment-v${version}.sql`));
  createDatabaseFromSql(join(root, 'frame.db'), join(CUT, 'frame.sql'));
  createDatabaseFromSql(join(root, 'insights.sqlite'), join(CUT, 'insights.sql'));
}

function objects(db, type) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all(type).map(row => row.name);
}

function databaseContents(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    return {
      version: getUserVersion(db),
      triggers: objects(db, 'trigger'),
      indexes: objects(db, 'index'),
      rows: Object.fromEntries(objects(db, 'table').map(name => [name, db.prepare(`SELECT * FROM "${name}"`).all()])),
    };
  } finally { db.close(); }
}

function installationContents(config) {
  return Object.fromEntries(backupTargets(config).map(({ role, path, kind }) => {
    if (kind === 'sqlite') return [role, databaseContents(path)];
    if (kind === 'directory') return [role, [
      readFileSync(join(path, 'registry.json')),
      readFileSync(join(path, 'models', '11111111-1111-4111-8111-111111111111.tflite')),
    ]];
    return [role, readFileSync(path, 'utf8')];
  }));
}

function cutGuard(config) {
  const { inventoryPath, markerPath, legacySettingsMarkerPath } = config.persistentState;
  return new PersistentStateGuard({ inventoryPath, markerPath, legacySettingsMarkerPath, targets: backupTargets(config) });
}

function releasedSchema() {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(readFileSync(join(CUT, 'enrichment-v15.sql'), 'utf8'));
    return {
      tables: [...objects(db, 'table'), ...SHARED_TABLES].sort(),
      triggers: [...objects(db, 'trigger'), ...SHARED_TRIGGERS].sort(),
    };
  } finally { db.close(); }
}

test('fresh install adds photo owners without new tables', async t => {
  const root = mkdtempSync(join(tmpdir(), 'fresh-13-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = fixtureConfig(root);
  const first = await openInstallation(config, 'initialize');
  try {
    const db = first.enrichment.db;
    assert.equal(first.enrichmentMigration.fresh, true);
    assert.equal(getUserVersion(db), 24);
    assert.equal(first.inventory.upgrade.stateVersion, 31);
    assert.equal(JSON.parse(readFileSync(config.settingsPath)).version, 13);
    assert.deepEqual(objects(db, 'table'), releasedSchema().tables);
    assert.deepEqual(objects(db, 'trigger'), releasedSchema().triggers);
    assert.equal(config.curateRefereeEnabled, false);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM curate_ai_backends').get().n, 0);
  } finally { closeInstallation(first); }
});

for (const [state, schema, settings] of [[15, 12, 7], [28, 22, 11]]) {
  test(`sealed ${schema}/${settings}/${state} → 24/13/31 preserves recovery and active state`, async t => {
    const workspace = mkdtempSync(join(tmpdir(), 'sealed-13-'));
    t.after(() => rmSync(workspace, { recursive: true, force: true }));
    const root = join(workspace, 'source');
    materializeSealedInstallation(root, state);
    const config = fixtureConfig(root);
    const before = installationContents(config);
    const prior = before['enrichment.sqlite'];
    assert.equal(prior.version, schema);
    assert.equal(JSON.parse(before['settings.json']).version, settings);
    assert.equal(JSON.parse(before['persistent-state.json']).upgrade.stateVersion, state);
    assert.equal(prior.triggers.filter(name => name.startsWith('curate_')).length, state === 15 ? 0 : 25);

    const first = await openInstallation(config, 'verify');
    const point = first.inventory.upgrade.recoveryPoint;
    try {
      assert.deepEqual(first.enrichmentMigration.applied, [23, 24]);
      assert.equal(first.inventory.upgrade.stateVersion, 31);
      assert.equal(point.fromStateVersion, state);
      const db = first.enrichment.db;
      assert.equal(getUserVersion(db), 24);
      assert.deepEqual(objects(db, 'table'), [...new Set([...Object.keys(prior.rows), ...SHARED_TABLES])].sort());
      assert.deepEqual(objects(db, 'trigger'), releasedSchema().triggers);
      assert.deepEqual(objects(db, 'index').filter(name => name.startsWith('idx_curate_source_')), []);
      const saved = JSON.parse(readFileSync(config.settingsPath));
      assert.equal(saved.version, 13);
      assert.deepEqual(saved.curate, { burstGrouping: true, refereeEnabled: state === 15, refereeModel: 'test-vision' });
      assert.equal(config.curateRefereeEnabled, state === 15);
      assert.deepEqual(Object.keys(saved.enrich).filter(k => k.startsWith('embeddings')), []);
      assert.ok(db.prepare('SELECT COUNT(*) n FROM decision_intents').get().n > 0);
      assert.equal(first.enrichment.deadSyncJobCount(), 1);
      if (state === 28) {
        assert.equal(first.enrichment.aiLimits.providerStatus('d'.repeat(64)).state, 'paused');
        for (const id of ['00000000-0000-0000-0000-000000000011', '00000000-0000-0000-0000-000000000012']) {
          assert.throws(() => first.enrichment.decisions.assertAvailable([id]), { code: 'curate_unavailable' });
        }
        assert.equal(db.prepare('SELECT COUNT(*) n FROM decision_operations').get().n, 1);
      }
    } finally { closeInstallation(first); }

    // Check every protected and recomputable role on a clean volume, including
    // the exact prior inventory. The recovery point must predate *all* writes.
    const rollback = fixtureConfig(join(workspace, 'rollback'));
    restoreSnapshot(join(config.backup.dir, point.snapshotName), rollback);
    assert.deepEqual(installationContents(rollback), before);
    const old = cutGuard(rollback);
    old.preflight();
    assert.equal((await preparePersistentStateUpgrade({ guard: old, config: rollback,
      currentStateVersion: state, currentServerVersion: '1.2.7' })).action, 'none');

    const after = databaseContents(config.databasePath);
    for (const [name, rows] of Object.entries(prior.rows)) {
      if (['assets','ai_tag_sync','caption_writeback','pending_sync_jobs'].includes(name)) {
        for (const row of rows) row.owner_id = '';
      }
      assert.deepEqual(after.rows[name], rows, `preserve ${name}`);
    }
    const older = cutGuard(config);
    older.preflight();
    await assert.rejects(preparePersistentStateUpgrade({ guard: older, config,
      currentStateVersion: state, currentServerVersion: '1.2.7' }), { code: 'persistent_state_downgrade_refused' });
    const migratedSettings = readFileSync(config.settingsPath);
    const second = await openInstallation(fixtureConfig(root), 'verify');
    let snapshot;
    try {
      assert.deepEqual(second.enrichmentMigration.applied, []);
      assert.deepEqual(second.inventory.upgrade.recoveryPoint, point);
      assert.deepEqual(readFileSync(config.settingsPath), migratedSettings);
      snapshot = await runBackup(config);
      assert.equal(snapshot.complete, true);
    } finally { closeInstallation(second); }
    assert.deepEqual(databaseContents(config.databasePath), after);

    const restored = fixtureConfig(join(workspace, 'restored'));
    restoreSnapshot(snapshot.dir, restored);
    assert.deepEqual(installationContents(restored), installationContents(config));
    const reopened = await openInstallation(restored, 'verify');
    try { assert.deepEqual(reopened.enrichmentMigration.applied, []); }
    finally { closeInstallation(reopened); }
    assert.deepEqual(databaseContents(restored.databasePath), after);
  });
}

test('ordinary asset updates clear imported v28 flags once and restart does not reimport them', async t => {
  const root = mkdtempSync(join(tmpdir(), 'availability-28-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  materializeSealedInstallation(root, 28);
  const offline = '00000000-0000-0000-0000-000000000011';
  const trashed = '00000000-0000-0000-0000-000000000012';
  const first = await openInstallation(fixtureConfig(root), 'verify');
  try {
    const repo = first.enrichment;
    repo.upsertAsset({ id: offline, isTrashed: false });
    assert.throws(() => repo.decisions.assertAvailable([offline]), { code: 'curate_unavailable' });
    repo.upsertAsset({ id: offline, isOffline: false });
    repo.decisions.assertAvailable([offline]);
  } finally { closeInstallation(first); }
  const second = await openInstallation(fixtureConfig(root), 'verify');
  try {
    const repo = second.enrichment;
    repo.decisions.assertAvailable([offline]);
    assert.throws(() => repo.decisions.assertAvailable([trashed]), { code: 'curate_unavailable' });
    repo.upsertAsset({ id: trashed, isTrashed: false });
    repo.decisions.assertAvailable([trashed]);
  } finally { closeInstallation(second); }
});

test('an interruption after settings migration reuses the original v15 recovery point', async t => {
  const root = mkdtempSync(join(tmpdir(), 'interrupted-13-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  materializeSealedInstallation(root, 15);
  const config = fixtureConfig(root);
  const before = installationContents(config);
  const guard = cutGuard(config);
  guard.preflight();
  const point = await preparePersistentStateUpgrade({ guard, config, currentServerVersion: '1.0.0-fixture' });
  new SettingsStore({ filePath: config.settingsPath, config, env: {} }).load();
  assert.equal(JSON.parse(readFileSync(config.settingsPath)).version, 13);
  assert.equal(databaseContents(config.databasePath).version, 12);
  const resumed = await openInstallation(fixtureConfig(root), 'verify');
  try {
    assert.deepEqual(resumed.enrichmentMigration.applied, [23, 24]);
    assert.equal(resumed.inventory.upgrade.recoveryPoint.snapshotName, point.snapshotName);
    assert.equal(resumed.inventory.upgrade.pending, null);
  } finally { closeInstallation(resumed); }
  const prior = fixtureConfig(join(root, 'prior'));
  restoreSnapshot(join(config.backup.dir, point.snapshotName), prior);
  assert.deepEqual(installationContents(prior), before);
});

test('migration 23 rolls trigger removal and availability import back together on failure', t => {
  const root = mkdtempSync(join(tmpdir(), 'interrupted-23-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  materializeSealedInstallation(root, 28);
  const repo = new Repository(fixtureConfig(root).databasePath);
  t.after(() => repo.close());
  const db = repo.db;
  const before = objects(db, 'trigger');
  // Simulate an unavailable target for the final import after dropping the
  // preview triggers. An ordinary retry must still see the original schema.
  db.exec('CREATE VIEW decision_availability AS SELECT asset_id FROM review_list');
  assert.throws(() => repo.initSchema(), /decision_availability/);
  assert.equal(getUserVersion(db), 22);
  assert.deepEqual(objects(db, 'trigger'), before);
  db.exec('DROP VIEW decision_availability');
  assert.deepEqual(repo.initSchema().applied, [23, 24]);
  assert.deepEqual(objects(db, 'trigger'), releasedSchema().triggers);
  assert.equal(db.prepare('SELECT count(*) n FROM decision_availability').get().n, 2);
});

test('1.3.1 upgrade keeps single-account work, reads no library, does not analyze, and leaves a usable v29 snapshot', async t => {
  const root = mkdtempSync(join(tmpdir(), 'owner-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = fixtureConfig(join(root, 'source'));
  const id = '00000000-0000-4000-8000-000000000001';
  const owner = '00000000-0000-4000-8000-000000000002';
  cpSync(join(WHOLE_INSTALL_FIXTURE, 'wake-word-models-v1'),config.wakeWordModelsDir,{recursive:true});
  const before = await openInstallation(config, 'initialize');
  try {
    const repo = before.enrichment;
    repo.upsertAsset({id});
    const run = repo.recordProcessingRun({assetId:id,provider:'test',model:'test',promptVersion:'v1',
      taxonomyVersion:'v1',status:'succeeded',normalizedOutput:{caption:'Saved caption'}});
    repo.aiTagSync.enqueue(id,run);
    repo.captionWritebackEnqueue([id]);
    repo.recordDecision({assetIds:[id],action:'approve',addTags:['frame/eligible'],removeTags:[]});
    // Restoring the snapshot must also bring back where discovery stood.
    repo.db.prepare('INSERT INTO enrich_discovery(id,source_key,state_json) VALUES(1,?,?)')
      .run('synthetic', JSON.stringify({ ready: true, watermark: 1, fullAt: 1, scan: null }));
    repo.db.exec(TO_SCHEMA_23);
  } finally { closeInstallation(before); }
  const inventory = JSON.parse(readFileSync(config.persistentState.inventoryPath));
  inventory.upgrade.stateVersion = 29;
  inventory.upgrade.serverVersion = '1.3.1';
  writeFileSync(config.persistentState.inventoryPath,JSON.stringify(inventory));
  const settings = JSON.parse(readFileSync(config.settingsPath));
  writeFileSync(config.settingsPath,JSON.stringify({...settings,version:12}));
  const prior = installationContents(config);
  const install = await openInstallation(config,'verify');
  const point = install.inventory.upgrade.recoveryPoint;
  try {
    const repo = install.enrichment;
    assert.deepEqual(install.enrichmentMigration.applied,[24]);
    assert.equal(repo.db.prepare('SELECT COUNT(*) n FROM enrich_discovery').get().n,0);
    assert.equal(point.fromStateVersion,29);
    assert.equal(install.inventory.upgrade.stateVersion,31);
    assert.deepEqual(JSON.parse(readFileSync(config.settingsPath)),settings);
    assert.equal(repo.assetOwner(id),'');
    assert.equal(repo.captionWritebackNext()[0].caption,'Saved caption');
    assert.equal(repo.nextSyncJob().action,'approve');
    assert.equal(repo.aiTagSync.next().length,1);
    const { PhotoWriters } = await import('../../src/enrich/photoWriters.mjs');
    const { ReviewService } = await import('../../src/enrich/reviewService.mjs');
    const { CaptionWritebackService } = await import('../../src/enrich/captionWriteback.mjs');
    const { AiTagSyncService } = await import('../../src/enrich/aiTagSync.mjs');
    const { TagWriteCoordinator } = await import('../../src/enrich/tagWriteCoordinator.mjs');
    const tags = [], requests = [], writes = [];
    const immich = {
      async requestJson(path) {
        requests.push(path);
        return { '/server/version':{major:4,minor:0,patch:1}, '/api-keys/me':{permissions:['all']},
          '/users/me':{id:owner} }[path];
      },
      async getAsset() { return {id,ownerId:owner,type:'IMAGE',tags}; },
      async assetUpdateMethod() { return 'PATCH'; },
      async updateAsset(assetId, body) { writes.push([assetId,body.description]); },
      async listTags() { return [{id:'eligible',value:'frame/eligible'}]; },
      async tagAssetsBulk({assetIds,tagIds}) {
        writes.push([assetIds[0], ...tagIds]); tags.push(...await this.listTags()); return {count:1};
      },
    };
    repo.writers = new PhotoWriters(repo,immich);
    const options = {repo,immich,config:{enrichEnabled:true,captionWriteback:true},tagWrites:new TagWriteCoordinator()};
    const review = new ReviewService({...options,verifyDelayMs:0});
    const ai = new AiTagSyncService({...options,review});
    ai.stopped=false;
    await ai.tick();
    await new CaptionWritebackService(options).pushOne(repo.captionWritebackNext()[0]);
    await review.pushDecisionToImmich(repo.nextSyncJob());
    assert.deepEqual(requests,['/server/version','/api-keys/me','/users/me']);
    assert.deepEqual(writes,[[id,'Saved caption'],[id,'eligible']]);
    assert.equal(repo.assetOwner(id),owner);
    assert.equal(repo.db.prepare('SELECT COUNT(*) n FROM processing_runs').get().n,1);
  } finally { closeInstallation(install); }

  const older = cutGuard(config);
  older.preflight();
  await assert.rejects(preparePersistentStateUpgrade({guard:older, config, currentStateVersion:29,
    currentServerVersion:'1.3.1'}), {code:'persistent_state_downgrade_refused'});
  const restored = fixtureConfig(join(root,'restored'));
  restoreSnapshot(join(config.backup.dir,point.snapshotName),restored);
  assert.deepEqual(installationContents(restored),prior);
  const guard = cutGuard(restored);
  guard.preflight();
  assert.equal((await preparePersistentStateUpgrade({guard,config:restored,currentStateVersion:29,
    currentServerVersion:'1.3.1'})).action,'none');
});

test('1.4.0 upgrade adds the AI requests setting at 1, changes nothing else, and leaves a usable v30 snapshot', async t => {
  const root = mkdtempSync(join(tmpdir(), 'request-limit-upgrade-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = fixtureConfig(join(root, 'source'));
  cpSync(join(WHOLE_INSTALL_FIXTURE, 'wake-word-models-v1'), config.wakeWordModelsDir, { recursive: true });
  const before = await openInstallation(config, 'initialize');
  try {
    // The last run was cut off by the upgrade, and another connection is paused.
    before.enrichment.aiLimits.startProvider('a'.repeat(64));
    before.enrichment.aiLimits.finish(before.enrichment.aiLimits.startProvider('b'.repeat(64)), new Error('synthetic'));
  } finally { closeInstallation(before); }
  const settings = { ...JSON.parse(readFileSync(config.settingsPath)), version: 12,
    enrich: { defaultProvider: 'venice', veniceModel: 'example-model', scheduledEnabled: true } };
  writeFileSync(config.settingsPath, JSON.stringify(settings));
  const inventory = JSON.parse(readFileSync(config.persistentState.inventoryPath));
  inventory.upgrade.stateVersion = 30;
  inventory.upgrade.serverVersion = '1.4.0';
  writeFileSync(config.persistentState.inventoryPath, JSON.stringify(inventory));
  const prior = installationContents(config);

  const install = await openInstallation(config, 'verify');
  const point = install.inventory.upgrade.recoveryPoint;
  let snapshot;
  try {
    assert.equal(point.fromStateVersion, 30);
    assert.equal(install.inventory.upgrade.stateVersion, 31);
    assert.deepEqual(install.enrichmentMigration.applied, []);
    assert.deepEqual(JSON.parse(readFileSync(config.settingsPath)), { ...settings, version: 13 });
    assert.deepEqual(databaseContents(config.databasePath), prior['enrichment.sqlite']);
    for (const provider of Object.values(config.providers)) assert.equal(provider.requestLimit, 1);
    install.settings.update({ enrich: { veniceRequestLimit: 4 } });
    snapshot = await runBackup(config);
    assert.equal(snapshot.complete, true);
  } finally { closeInstallation(install); }

  // An ordinary backup keeps the number.
  const restored = fixtureConfig(join(root, 'restored'));
  restoreSnapshot(snapshot.dir, restored);
  const reopened = await openInstallation(restored, 'verify');
  try {
    assert.equal(restored.providers.venice.requestLimit, 4);
    assert.equal(restored.providers.cloud_openai.requestLimit, 1);
    assert.equal(restored.defaultProvider, 'venice');
  } finally { closeInstallation(reopened); }

  // 1.4.0 refuses the upgraded folder, and starts on the recovery point.
  const older = cutGuard(config);
  older.preflight();
  await assert.rejects(preparePersistentStateUpgrade({ guard: older, config, currentStateVersion: 30,
    currentServerVersion: '1.4.0' }), { code: 'persistent_state_downgrade_refused' });
  const rollback = fixtureConfig(join(root, 'rollback'));
  restoreSnapshot(join(config.backup.dir, point.snapshotName), rollback);
  assert.deepEqual(installationContents(rollback), prior);
  const old = cutGuard(rollback);
  old.preflight();
  assert.equal((await preparePersistentStateUpgrade({ guard: old, config: rollback, currentStateVersion: 30,
    currentServerVersion: '1.4.0' })).action, 'none');
});
