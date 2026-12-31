import { ImmichApiError, isSystemicImmichError } from '../immich.mjs';
import { beginPhotoWrite } from './photoWriters.mjs';
import { awaitDrain } from '../lifecycle.mjs';
import { configuredSecrets, sanitizeDiagnostic } from '../diagnostics.mjs';
import { PHOTO_NOT_SHOWN, UnclearPhotoAnswerError, readPhoto, reportsPhotoMissing } from './missingPhoto.mjs';

// Independent durable backlog, shared write boundary. Backoff never holds
// the coordinator, and a large AI backlog cannot fill the decision queue.
const BACKOFF_MS = 30000;
const IDLE_MS = 5000;

export class AiTagSyncService {
  constructor({ repo, immich, review, tagWrites, config, log = () => {} }) {
    Object.assign(this, { repo, immich, review, tagWrites, config, log });
    this.store = repo.aiTagSync;
    this.stopped = true;
    this.done = null;
    this.waker = null;
  }

  status() { return { ...this.store.status(), needsUserRead: Boolean(this.repo.writers?.needsPermission), paused: !this.config.enrichEnabled }; }
  retry() { const n = this.store.retry(); this.wake(); return n; }
  wake() { this.waker?.(); }
  start() {
    if (this.done) return;
    this.stopped = false;
    this.done = this.loop().finally(() => { this.done = null; });
  }
  async stop(timeoutMs = 3000) {
    this.stopped = true;
    this.wake();
    return this.done ? awaitDrain(this.done, timeoutMs) : true;
  }

  async loop() {
    while (!this.stopped) {
      let worked = false;
      try { worked = await this.tick(); }
      catch (error) {
        // Database/read failures also must not create an unhandled rejection.
        this.log(`AI tag sync will retry: ${this.diagnostic(error)}`);
      }
      if (!worked) await this.sleep(IDLE_MS);
    }
  }

  diagnostic(error) {
    return sanitizeDiagnostic(error instanceof Error ? error.message : error, {
      secrets: configuredSecrets(this.config, this.immich),
    });
  }

  async tick() {
    if (!this.config.enrichEnabled || this.store.retryAfter() > Date.now()) return false;
    if (!this.store.next(1).length && !(this.repo.writers && !this.repo.mainUser && this.store.hasFailed())) return false;
    const write = await beginPhotoWrite(this.repo, this.immich);
    const immich = write.client;
    return this.tagWrites.run(async () => {
      if (!write.current() || !this.config.enrichEnabled || this.stopped) return false;
      // Choose and snapshot only AFTER acquiring the write boundary.
      const batch = this.store.next();
      if (!batch.length) return false;
      const active = [];
      const remoteAssets = new Map();
      let attempted = null;
      let stage = 'read';
      let unconfirmed = null;
      // Photos for which Immich refused a tag write that named only them, with
      // its answer. They leave the round there; the others finish theirs.
      const refused = new Map();
      // Immich refused a photo, or was not answering normally for one: pause
      // as after an error.
      const settle = () => {
        const problem = refused.size ? this.diagnostic(refused.values().next().value) : unconfirmed;
        this.store.defer(problem, problem ? Date.now() + BACKOFF_MS : 0);
      };
      // One photo's result, once per round: a refusal of its own comes first.
      const finish = (item, error = null) => {
        const reason = refused.get(item.assetId) ?? error;
        if (reason) this.store.failure(item, this.diagnostic(reason));
        else this.store.mark(item, 'written');
      };
      try {
        for (const item of batch) {
          if (!this.store.current(item)) continue;
          attempted = item;
          let photo;
          try { photo = await readPhoto(immich, item.assetId); }
          catch (error) {
            if (!(error instanceof UnclearPhotoAnswerError)) throw error;
            // This photo waits behind the others. Read no further, but let the
            // photos read so far finish, so that it cannot hold them up.
            unconfirmed = this.diagnostic(error);
            this.store.wait(item, unconfirmed);
            break;
          }
          const { asset, missing } = photo;
          if (missing) {
            this.store.mark(item, 'skipped', PHOTO_NOT_SHOWN);
            continue;
          }
          const owner = this.repo.rememberOwner(item.assetId, asset.ownerId) || this.repo.assetOwner(item.assetId);
          if (!write.forOwner(owner)) continue;
          if (!Array.isArray(asset?.tags)) {
            throw new ImmichApiError('Immich did not expose asset tags. Enable Tags for the API-key account and grant tag.read, tag.create, and tag.asset.', 403);
          }
          remoteAssets.set(item.assetId, asset);
          active.push(item);
        }
        if (!active.length) { settle(); return true; }
        stage = 'write';
        const assetIds = active.map(item => item.assetId);
        const localTagsByAsset = this.repo.loadAiTagsForSync(assetIds);
        await this.review.syncAiTagsForAssets(assetIds, undefined, { immich, localTagsByAsset, remoteAssets, refused });
        await this.checkWrites(write, active, localTagsByAsset, refused, (item, error) => {
          unconfirmed = this.diagnostic(error);
          this.store.wait(item, unconfirmed);
        });
        // Attempts count only now: an outage until here costs nobody one.
        for (const item of active) finish(item);
        settle();
      } catch (error) {
        const message = this.diagnostic(error);
        const systemic = error.code !== 'immich_tag_inconsistent' && isSystemicImmichError(error);
        if (!systemic) {
          for (const item of stage === 'read' ? (attempted ? [attempted] : []) : active) {
            const passedCheck = error.code === 'immich_tag_inconsistent' && !error.assetIds.includes(item.assetId);
            finish(item, passedCheck ? null : error);
          }
        }
        this.store.defer(message, Date.now() + BACKOFF_MS);
      }
      return true;
    }, { priority: 0 });
  }

  // Reads every photo again after the writes, except the refused ones. One
  // that Immich reports as missing by then leaves the batch and waits behind
  // the others: its next round reads it first and decides. The rest is checked
  // without it.
  async checkWrites(write, active, localTagsByAsset, refused, wait) {
    for (;;) {
      const assetIds = active.map(item => item.assetId).filter(assetId => !refused.has(assetId));
      if (!assetIds.length) return;
      try {
        await this.review.verifyAndRepairTags({ assetIds, add: [], remove: [] }, {
          immich: write.client, localTagsByAsset, verifyAiRemovals: true, refused,
          checkOwner: (id, owner) => {
            if (!owner) return;
            this.repo.rememberOwner(id, owner);
            if (!write.forOwner(owner)) {
              throw Object.assign(new Error('Photo is waiting for its owner.'), { waitingId: id });
            }
          },
        });
        return;
      } catch (error) {
        const waiting = active.findIndex(item => item.assetId === error.waitingId);
        if (waiting >= 0) { active.splice(waiting, 1); continue; }
        const gone = active.findIndex(item => reportsPhotoMissing(error, item.assetId));
        if (gone < 0) throw error;
        wait(...active.splice(gone, 1), error);
      }
    }
  }

  sleep(ms) {
    return new Promise(resolve => {
      const finish = () => { clearTimeout(timer); this.waker = null; resolve(); };
      const timer = setTimeout(finish, ms);
      timer.unref?.();
      this.waker = finish;
      if (this.stopped) finish();
    });
  }
}
