import { sanitizeDiagnostic } from '../diagnostics.mjs';

export const AI_TAG_SYNC_SCHEMA = `
CREATE TABLE IF NOT EXISTS ai_tag_sync (
  asset_id TEXT PRIMARY KEY REFERENCES assets(asset_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','written','skipped','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at INTEGER NOT NULL,
  owner_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_ai_tag_sync_pending ON ai_tag_sync(status, updated_at, asset_id);
CREATE TABLE IF NOT EXISTS ai_tag_sync_state (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  retry_after INTEGER NOT NULL DEFAULT 0,
  last_error TEXT
);
`;

// One row per photo, no copied tag payload. The processing-run id protects
// newer work from completion/failure of a stale HTTP request.
export class AiTagSyncStore {
  constructor(db, mainUser = () => '') { this.db = db; this.mainUser = mainUser; }

  enqueue(assetId, runId) {
    this.db.prepare(`INSERT INTO ai_tag_sync(asset_id,generation,status,updated_at,owner_id)
      VALUES (?,?,'pending',?,(SELECT owner_id FROM assets WHERE asset_id=?)) ON CONFLICT(asset_id) DO UPDATE SET
      owner_id=COALESCE(NULLIF(ai_tag_sync.owner_id,''),excluded.owner_id),
      generation=excluded.generation,status='pending',attempts=0,last_error=NULL,updated_at=excluded.updated_at
    `).run(assetId, runId, Date.now(), assetId);
  }

  next(limit = 10) {
    const user = this.mainUser();
    // Merge two ordered index ranges. An IN plus ORDER BY can scan the
    // entire waiting backlog or sort all writable rows on every turn.
    const select = "SELECT asset_id AS assetId,generation,attempts,updated_at FROM ai_tag_sync WHERE status='pending'";
    const ranges = user ? `${select} AND owner_id='' UNION ALL ${select} AND owner_id=?` : select;
    return this.db.prepare(`SELECT assetId,generation,attempts FROM (
      ${ranges} ORDER BY updated_at,assetId LIMIT ?)`).all(...(user ? [user] : []), Math.max(1, Math.min(10, limit)));
  }

  hasFailed() {
    return Boolean(this.db.prepare("SELECT 1 FROM ai_tag_sync WHERE status='failed' LIMIT 1").get());
  }

  retryAfter() {
    return this.db.prepare('SELECT retry_after FROM ai_tag_sync_state WHERE id=1').get()?.retry_after ?? 0;
  }

  current(item) {
    return this.db.prepare(`SELECT 1 FROM ai_tag_sync WHERE asset_id=? AND generation=? AND status='pending'`)
      .get(item.assetId, item.generation) !== undefined;
  }

  mark(item, status, error = null) {
    return Number(this.db.prepare(`UPDATE ai_tag_sync SET status=?,last_error=?,updated_at=?
      WHERE asset_id=? AND generation=? AND status='pending'`)
      .run(status, error ? sanitizeDiagnostic(error) : null, Date.now(), item.assetId, item.generation).changes);
  }

  failure(item, error) {
    this.db.prepare(`UPDATE ai_tag_sync SET attempts=attempts+1,last_error=?,updated_at=?,
      status=CASE WHEN attempts+1>=5 THEN 'failed' ELSE 'pending' END
      WHERE asset_id=? AND generation=? AND status='pending'`)
      .run(sanitizeDiagnostic(error), Date.now(), item.assetId, item.generation);
  }

  // Still pending with its attempts untouched, but behind the other photos.
  wait(item, error) {
    this.db.prepare(`UPDATE ai_tag_sync SET last_error=?,updated_at=?
      WHERE asset_id=? AND generation=? AND status='pending'`)
      .run(sanitizeDiagnostic(error), Date.now(), item.assetId, item.generation);
  }

  defer(error, retryAfter) {
    this.db.prepare(`INSERT INTO ai_tag_sync_state(id,retry_after,last_error) VALUES(1,?,?)
      ON CONFLICT(id) DO UPDATE SET retry_after=excluded.retry_after,last_error=excluded.last_error`)
      .run(retryAfter, error ? sanitizeDiagnostic(error) : null);
  }

  // Photos Immich did not show are the only skipped ones in this queue. They
  // may be back, or may have been skipped by mistake, so check them again.
  retry() {
    const result = this.db.prepare(`UPDATE ai_tag_sync SET status='pending',attempts=0,last_error=NULL
      WHERE status IN ('failed','skipped')`).run();
    this.defer(null, 0);
    return Number(result.changes);
  }

  status() {
    const counts = queueCounts(this.db, 'ai_tag_sync', this.mainUser());
    const state = this.db.prepare('SELECT retry_after,last_error FROM ai_tag_sync_state WHERE id=1').get();
    const failure = this.db.prepare(`SELECT last_error FROM ai_tag_sync WHERE status='failed' ORDER BY updated_at DESC LIMIT 1`).get();
    return { ...counts, retryAfter: state?.retry_after ?? 0, lastError: state?.last_error ?? failure?.last_error ?? null };
  }
}

// Only page status uses this cache. Workers always read live indexed ranges.
const cachedCounts = new WeakMap();
export function queueCounts(db, table, user) {
  if (!cachedCounts.has(db)) cachedCounts.set(db, new Map());
  const cache = cachedCounts.get(db);
  const previous = cache.get(table);
  if (previous?.user === user && previous.until > performance.now()) return { ...previous.counts };
  const counts = { pending: 0, written: 0, skipped: 0, failed: 0, waiting: 0 };
  const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM ${table} GROUP BY status`).all();
  for (const row of rows) {
    if (Object.hasOwn(counts, row.status)) counts[row.status] = Number(row.n);
  }
  if (user) {
    counts.waiting = db.prepare(`SELECT COUNT(*) AS n FROM ${table}
      WHERE status='pending' AND owner_id NOT IN ('',?)`).get(user).n;
    counts.pending -= counts.waiting;
  }
  if (rows.some(row => row.n >= 10_000)) cache.set(table, { user, counts: { ...counts }, until: performance.now() + 5000 });
  else cache.delete(table);
  return counts;
}
