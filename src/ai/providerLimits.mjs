import { createHash, randomUUID } from 'node:crypto';
import { enrichmentProviderConfiguration, ProviderRequestError } from '../enrich/providers.mjs';

export const AI_RECOVERY_DELAY_MS = 30_000;
export const AI_RECOVERY_COOLDOWN_MS = 15 * 60_000;
const digest = value => createHash('sha256').update(value).digest('hex');
const validKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key);

// Resolve from the actual pinned adapter, never today's Settings. Different
// models on the same endpoint/credential share failure protection. Persist only
// this opaque digest, never the endpoint, credentials or request configuration.
// This is a pause identity, not proof of independent hardware for scheduling.
export function aiBackendKey(provider) {
  const endpoint = enrichmentProviderConfiguration(provider).endpoint;
  if (!endpoint) throw new TypeError('An AI backend requires an explicit endpoint.');
  return digest(JSON.stringify([endpoint, provider.apiKey ?? '']));
}

export const AI_LIMIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS curate_ai_backends (
 backend_key TEXT PRIMARY KEY CHECK(length(backend_key)=64),
 state TEXT NOT NULL CHECK(state IN ('ready','cooldown','paused')),
 reason TEXT CHECK(reason IN ('auth','configuration','unavailable','interrupted')),
 retry_at INTEGER,
 token TEXT,
 recovering INTEGER NOT NULL DEFAULT 0 CHECK(recovering IN (0,1)),
 updated_ms INTEGER NOT NULL
);
`;

// What one answer says about the connection. `row` is what was known before the
// request: its state, its reason and whether it was a recovery request.
function connectionOutcome(row, error, now) {
  let state = 'ready', reason = null, retryAt = null;
  if (error instanceof ProviderRequestError) {
    if ([401, 403].includes(error.status)) { state = 'paused'; reason = 'auth'; }
    else if (error.connectionReason === 'configuration' || [404, 405].includes(error.status)) { state = 'paused'; reason = 'configuration'; }
    else if (error.invalidResponse) { /* Answer failure, not an outage. */ }
    else if (error.cancelled) {
      if (row.state === 'paused' && row.reason !== 'unavailable') {
        state = 'paused'; reason = row.reason;
      } else if (row.recovering) {
        state = 'cooldown'; reason = 'interrupted';
        retryAt = now + AI_RECOVERY_COOLDOWN_MS;
      }
    } else if (error.infrastructure) {
      // A failed explicit verification cannot turn an unresolved auth,
      // configuration or legacy interrupted pause into automatic work.
      if (row.state === 'paused' && row.reason !== 'unavailable') {
        state = 'paused'; reason = row.reason;
      } else {
        reason = 'unavailable'; state = 'cooldown';
        retryAt = now + Math.max(row.recovering ? AI_RECOVERY_COOLDOWN_MS : AI_RECOVERY_DELAY_MS, error.retryAfterMs ?? 0);
        if (!Number.isSafeInteger(retryAt)) { state = 'paused'; reason = 'configuration'; retryAt = null; }
      }
    }
  } else if (error) {
    // Unknown transport/programming failure: do not walk the queue to find
    // out whether it is global. Correct the adapter/configuration first.
    state = 'paused'; reason = 'configuration';
  }
  return { state, reason, retryAt };
}

export class ProviderLimits {
  constructor(repo, { now = Date.now } = {}) { this.repo = repo; this.now = now; }

  providerStatus(backendKey) {
    if (!validKey(backendKey)) throw new TypeError('Invalid AI backend identity.');
    const row = this.repo.db.prepare('SELECT state,reason,retry_at,token,updated_ms FROM curate_ai_backends WHERE backend_key=?').get(backendKey);
    if (!row) return { state: 'ready', reason: null };
    if (row.token) return { state: 'busy', reason: null };
    // Earlier previews made repeated temporary failures terminal. Interpret
    // those rows using the original failure time, never a fresh restart delay.
    if (row.state === 'cooldown' || (row.state === 'paused' && row.reason === 'unavailable')) {
      const retryAt = row.retry_at ?? row.updated_ms + AI_RECOVERY_COOLDOWN_MS;
      return { state: this.now() < retryAt ? 'cooldown' : 'recovery-ready', reason: row.reason, retryAt };
    }
    // Several requests at once can leave a pause together with a wait.
    return { state: row.state, reason: row.reason, ...(row.retry_at > this.now() ? { retryAt: row.retry_at } : {}) };
  }

  // Verification is deliberate; it may cross a terminal pause, never an active
  // request or an unexpired provider cooldown.
  startProvider(backendKey, { verification = false } = {}) {
    return this.repo.transaction(() => {
      const provider = this.providerStatus(backendKey);
      if (!['ready', 'recovery-ready'].includes(provider.state)
          && !(verification && provider.state === 'paused' && !provider.retryAt)) return { state: `provider-${provider.state}` };
      const ticket = { state: 'started', backendKey, token: randomUUID() };
      this.#ownProvider(ticket, verification || provider.state === 'recovery-ready');
      return ticket;
    });
  }

  #ownProvider(ticket, recovering) {
    this.repo.db.prepare(`INSERT INTO curate_ai_backends VALUES(?,'ready',NULL,NULL,?,?,?)
      ON CONFLICT(backend_key) DO UPDATE SET token=excluded.token,recovering=excluded.recovering,updated_ms=excluded.updated_ms`)
      .run(ticket.backendKey, ticket.token, Number(recovering), this.now());
  }

  // Called exactly once after transport, before answer validation. A bad answer
  // proves the provider answered; it is not a service-wide outage. Never refund
  // an already admitted call, including timeouts and interrupted recovery.
  finish(ticket, error = null) {
    return this.repo.transaction(() => {
      const row = this.repo.db.prepare('SELECT state,reason,recovering FROM curate_ai_backends WHERE backend_key=? AND token=?')
        .get(ticket.backendKey, ticket.token);
      if (!row) return false;
      const { state, reason, retryAt } = connectionOutcome(row, error, this.now());
      this.repo.db.prepare(`UPDATE curate_ai_backends SET state=?,reason=?,retry_at=?,token=NULL,recovering=0,updated_ms=?
        WHERE backend_key=? AND token=?`).run(state, reason, retryAt, this.now(), ticket.backendKey, ticket.token);
      return true;
    });
  }

  // One ticket can cover several requests. Store each connection problem while
  // the ticket is still out, and return it with release() after the last one.
  // The stored state only gets worse: a pause stays and the latest deadline
  // wins, so a late answer cannot hide an earlier problem. Returns what this
  // request said about the connection and what is stored now.
  record(ticket, error) {
    return this.repo.transaction(() => {
      const row = this.repo.db.prepare('SELECT state,reason,retry_at FROM curate_ai_backends WHERE backend_key=? AND token=?')
        .get(ticket.backendKey, ticket.token);
      const own = connectionOutcome({ state: 'ready', reason: null, recovering: 0 }, error, this.now());
      if (!row || own.state === 'ready') return { own, stored: null };
      const { state, reason } = row.state === 'paused' ? row : own;
      const retryAt = Math.max(row.retry_at ?? 0, own.retryAt ?? 0) || null;
      this.repo.db.prepare('UPDATE curate_ai_backends SET state=?,reason=?,retry_at=?,updated_ms=? WHERE backend_key=? AND token=?')
        .run(state, reason, retryAt, this.now(), ticket.backendKey, ticket.token);
      return { own, stored: { state, reason, ...(retryAt ? { retryAt } : {}) } };
    });
  }

  release(ticket) {
    this.repo.db.prepare('UPDATE curate_ai_backends SET token=NULL,updated_ms=? WHERE backend_key=? AND token=?')
      .run(this.now(), ticket.backendKey, ticket.token);
  }

  // Only the server owner performs recovery. Reopening a database for a
  // backup or a second reader must leave active leases and deadlines alone.
  // A wait stored while other requests were open is kept if it ends later.
  recoverInterrupted() {
    return this.repo.transaction(() => {
      const now = this.now();
      this.repo.db.prepare(`UPDATE curate_ai_backends SET
        state=CASE WHEN state='paused' AND reason!='unavailable' THEN 'paused' ELSE 'cooldown' END,
        reason=CASE WHEN state='paused' AND reason!='unavailable' THEN reason ELSE 'interrupted' END,
        retry_at=CASE WHEN state='paused' AND reason!='unavailable' THEN retry_at
          WHEN recovering=1 THEN MAX(COALESCE(retry_at,0),?) ELSE MAX(COALESCE(retry_at,0),?) END,
        token=NULL,recovering=0,updated_ms=? WHERE token IS NOT NULL`)
        .run(now + AI_RECOVERY_COOLDOWN_MS, now + AI_RECOVERY_DELAY_MS, now);
    });
  }

  // Retire only idle, healthy connections. Never age out a pause or cooldown.
  prune() {
    this.repo.db.prepare(`DELETE FROM curate_ai_backends WHERE backend_key IN
      (SELECT backend_key FROM curate_ai_backends WHERE state='ready' AND token IS NULL AND updated_ms<=? LIMIT 200)`)
      .run(this.now() - 30 * 60_000);
  }
}
