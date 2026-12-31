import { createHash, randomUUID } from 'node:crypto';
import { ACTION_RULES, HUMAN_TAGS } from './reviewActions.mjs';

function canonicalJson(value) {
  const order = (v) =>
    Array.isArray(v)
      ? v.map(order)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, order(v[k])]),
          )
        : v;
  return JSON.stringify(order(value));
}
const fingerprint = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export class CurateError extends Error {
  constructor(message, code = 'curate_conflict', status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

// Only this refusal can be retried with fresh Immich metadata. Keep the
// affected members internal to the service, out of the HTTP error message.
export class FlaggedPhotosError extends CurateError {
  constructor(assetIds, flags) {
    super('A selected photo is unavailable.', 'curate_unavailable');
    this.assetIds = assetIds;
    this.flags = flags;
  }
}

const UNDO_MS = 30 * 60_000;
const DAY = 86400000;
export const RECEIPT_MS = 30 * DAY;
export const TOMBSTONE_MS = 30 * DAY;
export const DECISION_SCHEMA = `
CREATE TABLE IF NOT EXISTS decision_availability (
 asset_id TEXT PRIMARY KEY, offline INTEGER, trashed INTEGER
);
CREATE TRIGGER IF NOT EXISTS decision_availability_cleanup AFTER DELETE ON review_list BEGIN
 DELETE FROM decision_availability WHERE asset_id=OLD.asset_id;
END;
CREATE TABLE IF NOT EXISTS decision_intents (
 asset_id TEXT NOT NULL, tag TEXT NOT NULL, present INTEGER NOT NULL,
 revision TEXT NOT NULL, synced_revision TEXT,
 PRIMARY KEY(asset_id,tag)
);
CREATE TABLE IF NOT EXISTS decision_operations (
 id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, receipt_json TEXT,
 before_json TEXT, created_at INTEGER NOT NULL, settled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decision_settled ON decision_operations(settled_at,id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_decision_undo_id ON decision_operations(json_extract(receipt_json,'$.undo.operationId'));
CREATE TABLE IF NOT EXISTS decision_operation_members (
 operation_id TEXT NOT NULL, asset_id TEXT NOT NULL, human_id INTEGER NOT NULL, scope_json TEXT NOT NULL,
 PRIMARY KEY(operation_id,asset_id)
);
CREATE INDEX IF NOT EXISTS idx_decision_member_asset ON decision_operation_members(asset_id);
CREATE TABLE IF NOT EXISTS decision_sync_links (job_id INTEGER PRIMARY KEY, operation_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_decision_sync_operation ON decision_sync_links(operation_id);
CREATE TRIGGER IF NOT EXISTS decision_sync_cleanup AFTER DELETE ON pending_sync_jobs BEGIN
 DELETE FROM decision_sync_links WHERE job_id=OLD.id;
END;
CREATE TABLE IF NOT EXISTS decision_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
`;

// Durable human intent is per owned tag; a queue entry is a wake-up for those
// assets, not authority to replay its historical tag payload. The existing
// bounded queue, coordinator and recovery UI are shared by every writer.
export class DecisionRepository {
  constructor(repo) { this.repo = repo; this.db = repo.db; this.pruneCursor = ''; }
  intent(assetId, tag) {
    return this.db.prepare('SELECT * FROM decision_intents WHERE asset_id=? AND tag=?').get(assetId, tag);
  }
  recordIntent(assetIds, add, remove, revision = randomUUID(), { synced = false } = {}) {
    const write = this.db.prepare(`INSERT INTO decision_intents VALUES(?,?,?,?,?)
      ON CONFLICT(asset_id,tag) DO UPDATE SET present=excluded.present,revision=excluded.revision,synced_revision=excluded.synced_revision`);
    for (const id of assetIds) for (const tag of [...add, ...remove]) {
      if (!HUMAN_TAGS.includes(tag)) throw new CurateError('Invalid decision tag.', 'invalid_decision_request', 400);
      write.run(id, tag, Number(add.includes(tag)), revision, synced ? revision : null);
    }
    return revision;
  }
  bootstrap(jobs) {
    if (this.db.prepare("SELECT 1 FROM decision_meta WHERE key='legacy-intents'").get()) return;
    this.repo.transaction(() => {
      const insert = this.db.prepare('INSERT OR IGNORE INTO decision_intents VALUES(?,?,?,?,NULL)');
      const present = this.db.prepare('SELECT 1 FROM asset_tags WHERE asset_id=? AND tag=?');
      for (const job of jobs()) {
        if (job.invalidReason) continue; // existing worker/recovery quarantines malformed envelopes
        for (const id of job.assetIds) for (const tag of [...job.add, ...job.remove]) {
          // The local human projection already includes all later decisions.
          // Never resurrect an older queued approval over a newer local Hide.
          insert.run(id, tag, Number(Boolean(present.get(id, tag))), `legacy:${job.id}`);
        }
      }
      this.db.prepare("INSERT INTO decision_meta VALUES('legacy-intents',1)").run();
    });
  }
  pendingFor(assetId) {
    return this.db.prepare(`SELECT * FROM decision_intents WHERE asset_id=? AND synced_revision IS NOT revision ORDER BY tag`).all(assetId);
  }
  acknowledge(rows) {
    this.repo.transaction(() => {
      const ack = this.db.prepare('UPDATE decision_intents SET synced_revision=? WHERE asset_id=? AND tag=? AND revision=?');
      for (const row of rows) ack.run(row.revision, row.asset_id, row.tag, row.revision);
    });
  }
  humanId(id) {
    return this.db.prepare('SELECT COALESCE(MAX(id),0) id FROM manual_overrides WHERE asset_id=?').get(id).id;
  }
  // Preserve known flags when a partial asset response omits either one.
  observeAvailability(asset) {
    const flag = value => typeof value === 'boolean' ? Number(value) : null;
    this.db.prepare(`INSERT INTO decision_availability(asset_id,offline,trashed)
      VALUES(?,?,?)
      ON CONFLICT(asset_id) DO UPDATE SET
        offline=COALESCE(excluded.offline,offline), trashed=COALESCE(excluded.trashed,trashed)`)
      .run(asset.id, flag(asset.isOffline), flag(asset.isTrashed));
  }

  unavailableMembers(ids) {
    const flags = [];
    const read = this.db.prepare(`SELECT a.asset_id AS id, a.missing_since, a.last_seen_at, d.offline, d.trashed
      FROM assets a LEFT JOIN decision_availability d ON d.asset_id=a.asset_id WHERE a.asset_id=?`);
    for (const id of ids) {
      const row = read.get(id);
      if (row?.missing_since || row?.offline || row?.trashed) flags.push(row);
    }
    return flags;
  }

  assertAvailable(ids) {
    const flags = this.unavailableMembers(ids);
    if (flags.some(row => row.missing_since))
      throw new CurateError('A selected photo is unavailable.', 'curate_unavailable');
    if (flags.length) throw new FlaggedPhotosError(ids, flags);
  }

  // Never upsert the photo here. A late response must not resurrect a removed
  // member, reset missing_since, or overwrite a newer availability observation.
  clearConfirmedFlags(flags) {
    const clear = this.db.prepare(`UPDATE decision_availability SET offline=0, trashed=0
      WHERE asset_id=? AND offline IS ? AND trashed IS ?
        AND EXISTS (SELECT 1 FROM assets WHERE asset_id=? AND last_seen_at=? AND missing_since IS NULL)`);
    for (const row of flags) {
      clear.run(row.id, row.offline, row.trashed, row.id, row.last_seen_at);
    }
  }

  // The current page sends only the server-issued Undo ID and its target.
  // Bind both before accepting a replay, even after the original has expired.
  applyUndo(input, now = Date.now()) {
    if (!input || typeof input !== 'object' || Array.isArray(input) || input.kind !== 'undo' ||
        typeof input.operationId !== 'string' || input.operationId.length > 128 ||
        typeof input.targetOperationId !== 'string' ||
        Object.keys(input).some(key => !['operationId', 'kind', 'targetOperationId'].includes(key))) {
      throw new CurateError('Invalid Undo operation.', 'invalid_decision_request', 400);
    }
    const { operationId, ...payload } = input;
    const hash = fingerprint(payload);
    return this.repo.transaction(() => {
      const old = this.db.prepare('SELECT payload_hash,receipt_json FROM decision_operations WHERE id=?').get(operationId);
      if (old) {
        if (old.payload_hash !== hash) throw new CurateError('This operation ID was already used for different work.');
        if (!old.receipt_json) throw new CurateError('This operation receipt expired.', 'curate_expired');
        return JSON.parse(old.receipt_json);
      }
      const row = this.db.prepare("SELECT receipt_json FROM decision_operations WHERE json_extract(receipt_json,'$.undo.operationId')=?")
        .get(operationId);
      const undo = row && JSON.parse(row.receipt_json).undo;
      if (!undo || undo.expiresAt <= now) throw new CurateError('This Undo expired.', 'curate_expired');
      if (undo.targetOperationId !== payload.targetOperationId)
        throw new CurateError('Operation scope does not match its issued ID.');
      return this.commit(operationId, hash, this.undoChanges(undo.targetOperationId), now, true);
    });
  }

  acceptCurrent(outcomes, now = Date.now()) {
    return this.repo.transaction(() => {
      const before = Object.entries(outcomes).map(([assetId,action]) => {
        const rule = ACTION_RULES[action];
        if (!rule) throw new CurateError('Unsupported action.', 'invalid_decision_request', 400);
        return this.before(assetId,rule.add,rule.remove,action);
      });
      return this.commit(randomUUID(),fingerprint({kind:'legacy',outcomes}),before,now);
    });
  }
  commit(id, hash, before, now, isUndo = false) {
    this.assertAvailable(before.map(r => r.assetId));
    // Group identical patches, retaining one local transaction for the full
    // keeper/remainder set. Queue capacity errors roll back every member.
    const groups = new Map();
    for (const row of before) {
      const owner = this.repo.assetOwner(row.assetId);
      const key = canonicalJson([owner,row.action,row.add,row.remove]);
      if (!groups.has(key)) groups.set(key, { owner, action: row.action, addTags: row.add, removeTags: row.remove, assetIds: [] });
      groups.get(key).assetIds.push(row.assetId);
    }
    for (const group of groups.values()) {
      const jobId = this.repo.recordDecision({ ...group, revision: id });
      this.db.prepare('INSERT INTO decision_sync_links VALUES(?,?)').run(jobId, id);
    }
    let undo = null;
    if (!isUndo) {
      undo = { operationId: randomUUID(), kind: 'undo', targetOperationId: id, expiresAt: now + UNDO_MS };
    }
    const receipt = { operationId: id, assetCount: before.length, savedLocally: true, sync: 'pending', undo };
    this.db.prepare('INSERT INTO decision_operations VALUES(?,?,?,?,?,NULL)')
      .run(id, hash, JSON.stringify(receipt), JSON.stringify(before), now);
    for (const row of before) this.db.prepare('INSERT INTO decision_operation_members VALUES(?,?,?,?)')
      .run(id, row.assetId, this.humanId(row.assetId), JSON.stringify([...row.add,...row.remove]));
    return receipt;
  }
  before(assetId, add, remove, action) {
    const tags = new Set(this.repo.loadAssetTagsFor([assetId])[assetId] ?? []);
    return { assetId, action, add, remove, previous: Object.fromEntries([...add,...remove].map(tag => [tag,tags.has(tag)])) };
  }
  undoChanges(target) {
    const row = this.db.prepare('SELECT before_json FROM decision_operations WHERE id=?').get(target);
    if (!row?.before_json) throw new CurateError('This Undo expired.', 'curate_expired');
    const members = this.db.prepare('SELECT * FROM decision_operation_members WHERE operation_id=?').all(target);
    if (members.some(m => this.humanId(m.asset_id) !== m.human_id)) throw new CurateError('A newer human decision prevents this Undo.');
    return JSON.parse(row.before_json).map(previous => {
      const add = Object.keys(previous.previous).filter(t => previous.previous[t]);
      const remove = Object.keys(previous.previous).filter(t => !previous.previous[t]);
      return this.before(previous.assetId, add, remove, 'restore');
    });
  }
  status(id) {
    const row = typeof id === 'string' && this.db.prepare('SELECT receipt_json FROM decision_operations WHERE id=?').get(id);
    if (!row?.receipt_json) throw new CurateError('Operation receipt unavailable.', 'curate_expired');
    const counts = { pending: 0, waiting: 0, synced: 0, superseded: 0 };
    const user = this.repo.mainUser;
    const queued = new Map(this.db.prepare(`SELECT a.value asset_id,j.owner_id,j.dead_at FROM decision_sync_links l
      JOIN pending_sync_jobs j ON j.id=l.job_id, json_each(j.asset_ids_json) a WHERE l.operation_id=?`)
      .all(id).map(r => [r.asset_id, r]));
    const members = this.db.prepare('SELECT * FROM decision_operation_members WHERE operation_id=?').all(id);
    for (const m of members) {
      const intents = JSON.parse(m.scope_json).map(t => this.intent(m.asset_id,t));
      const own = intents.filter(i => i?.revision === id);
      const job = queued.get(m.asset_id);
      if (user && job?.owner_id && job.owner_id !== user && !job.dead_at) counts.waiting++;
      else if (queued.has(m.asset_id) || own.some(i => i.synced_revision !== i.revision)) counts.pending++;
      else if (own.length !== intents.length) counts.superseded++;
      else counts.synced++;
    }
    const failed = this.db.prepare(`SELECT j.last_error FROM pending_sync_jobs j JOIN decision_sync_links l ON l.job_id=j.id
      WHERE l.operation_id=? AND j.dead_at IS NOT NULL LIMIT 1`).get(id);
    return { operationId: id, savedLocally: true, sync: counts.pending ? (failed ? 'failed' : 'pending') :
      (counts.waiting ? 'waiting' : counts.superseded ? 'superseded' : 'synced'), ...counts, lastError: counts.pending ? failed?.last_error ?? null : null };
  }
  retry(id) {
    this.status(id); // reject missing/tombstoned operation; do not rerun any AI
    return this.repo.transaction(() => {
      const members = this.db.prepare('SELECT asset_id FROM decision_operation_members WHERE operation_id=?').all(id);
      let count = 0;
      // A Frame action may already have synchronized human tags while this
      // operation's separately owned AI-tag portion is still parked.
      for (const link of this.db.prepare('SELECT job_id FROM decision_sync_links WHERE operation_id=?').all(id))
        count += this.repo.retryDeadSyncJobs(link.job_id);
      for (const m of members) {
        const rows = this.pendingFor(m.asset_id);
        if (!rows.length) continue;
        // Only queue pointers: no new human revision or local tag mutation.
        const existing = this.db.prepare(`SELECT j.id FROM pending_sync_jobs j JOIN decision_sync_links l ON l.job_id=j.id
          WHERE l.operation_id=? AND EXISTS(SELECT 1 FROM json_each(j.asset_ids_json) WHERE value=?) LIMIT 1`).get(id,m.asset_id);
        if (existing) this.repo.retryDeadSyncJobs(existing.id);
        else {
          const job = this.repo.enqueueDecisionSync({ assetIds:[m.asset_id], action:'restore',
            addTags:rows.filter(r=>r.present).map(r=>r.tag), removeTags:rows.filter(r=>!r.present).map(r=>r.tag) });
          this.db.prepare('INSERT INTO decision_sync_links VALUES(?,?)').run(job,id);
        }
        count++;
      }
      return { operationId:id, retried:count };
    });
  }
  prune(now = Date.now()) {
    // Settlement is indexed by operation/member and bounded per maintenance
    // pass. Outstanding intent (including parked/dismissed work) pins receipts.
    this.repo.transaction(() => {
      const candidates = this.db.prepare(`SELECT id FROM decision_operations
        WHERE settled_at IS NULL AND id>? ORDER BY id LIMIT 100`).all(this.pruneCursor);
      for (const {id} of candidates) {
        this.db.prepare(`UPDATE decision_operations SET settled_at=? WHERE id=? AND NOT EXISTS (
          SELECT 1 FROM decision_operation_members m, json_each(m.scope_json) t
          JOIN decision_intents i ON i.asset_id=m.asset_id AND i.tag=t.value
          WHERE m.operation_id=? AND i.revision=? AND i.synced_revision IS NOT i.revision
        ) AND NOT EXISTS(SELECT 1 FROM decision_sync_links WHERE operation_id=?)`).run(now,id,id,id,id);
      }
      this.pruneCursor = candidates.length === 100 ? candidates.at(-1).id : '';
      const expired = this.db.prepare(`SELECT id FROM decision_operations WHERE receipt_json IS NOT NULL AND settled_at<=? LIMIT 100`).all(now-RECEIPT_MS);
      for (const {id} of expired) {
        this.db.prepare('UPDATE decision_operations SET receipt_json=NULL,before_json=NULL WHERE id=?').run(id);
        this.db.prepare('DELETE FROM decision_operation_members WHERE operation_id=?').run(id);
      }
      this.db.prepare('DELETE FROM decision_operations WHERE id IN (SELECT id FROM decision_operations WHERE receipt_json IS NULL AND settled_at<=? LIMIT 100)').run(now-RECEIPT_MS-TOMBSTONE_MS);
    });
  }
}
