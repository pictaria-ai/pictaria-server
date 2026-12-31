import { awaitDrain } from '../lifecycle.mjs';
import { configuredSecrets, sanitizeDiagnostic } from '../diagnostics.mjs';
import { ImmichApiError, isSystemicImmichError } from '../immich.mjs';
import { PHOTO_NOT_SHOWN, readPhoto } from './missingPhoto.mjs';
import { beginPhotoWrite, refusedOtherOwner } from './photoWriters.mjs';

// Opt-in writeback of enrichment captions into Immich's description field,
// so photos become searchable in Immich itself by what's actually in them.
//
// Runs from its own durable queue (caption_writeback table) — deliberately
// separate from the decision-sync queue, which applies strictly in order: a
// library-sized caption backfill must never block a Curate decision from
// reaching Immich.
//
// The rule is "never knowingly overwrite a human": an empty description
// receives the caption; a description that exactly matches what we wrote
// before may be updated when a newer enrichment changes the caption; any
// other text is someone's own words and is skipped permanently. Immich does
// not offer a conditional asset update, so the read below is the final safe
// decision point before its unavoidable, narrow read-to-write interval.

const IDLE_POLL_MS = 5000;
const ERROR_BACKOFF_MS = 15000;
const BATCH_SIZE = 10;
const MAX_ATTEMPTS = 5;

// 404 and 405 refuse the method, not the photo, which Immich reports as 400 when
// it is missing: a proxy may not pass PATCH on, or an older Immich took over.
// The request decides, because reading the photo can fail with them, too.
const refusesPatch = (error) => error instanceof ImmichApiError
  && (error.status === 404 || error.status === 405) && Boolean(error.request?.startsWith('PATCH '));

export class CaptionWritebackService {
  constructor({ repo, immich, config, log = () => {} }) {
    this.repo = repo;
    this.immich = immich;
    this.config = config;
    this.log = log;
    this._running = false;
    this._wake = null;
    this._lastError = null;
    this._sessionWritten = 0;
    this._stopRequested = false;
    this._loopDone = null;
  }

  status() {
    return {
      enabled: Boolean(this.config.enrichEnabled && this.config.captionWriteback),
      paused: !this.config.enrichEnabled,
      ...this.repo.captionWritebackCounts(),
      needsUserRead: Boolean(this.repo.writers?.needsPermission),
      lastError: this._lastError,
    };
  }

  enqueue(assetIds) {
    const queued = this.repo.captionWritebackEnqueue(assetIds);
    if (queued > 0) {
      this.wake();
    }
    return queued;
  }

  backfill() {
    const queued = this.repo.captionWritebackBackfill();
    if (queued > 0) {
      this.wake();
    }
    return queued;
  }

  wake() {
    if (this._wake) {
      const wake = this._wake;
      this._wake = null;
      wake();
    }
  }

  start() {
    // Restartable: clear any stale stop request before spawning the loop.
    this._stopRequested = false;
    if (this._running) {
      return;
    }
    this._running = true;
    this._loopDone = this.#loop();
  }

  // Shutdown drain: signal the loop, wake an idle sleep, and resolve when the
  // in-flight write (if any) finishes — the queue is durable, so anything
  // still pending resumes on the next start. The wait is bounded so a stalled
  // Immich call can never hang shutdown; the server's force-exit timer stays
  // the backstop.
  async stop(timeoutMs = 3000) {
    this._stopRequested = true;
    this.wake();
    if (!this._loopDone) {
      return true;
    }
    // Returns false on give-up so the lifecycle registry can warn by name.
    return awaitDrain(this._loopDone, timeoutMs);
  }

  async #loop() {
    for (;;) {
      if (this._stopRequested) {
        this._running = false;
        return;
      }
      if (!this.config.enrichEnabled || !this.config.captionWriteback) {
        await this.#sleep(IDLE_POLL_MS);
        continue;
      }
      if (this.repo.writers && !this.repo.mainUser && this.repo.hasCaptionWork()) {
        await beginPhotoWrite(this.repo, this.immich);
      }
      const batch = this.repo.captionWritebackNext(BATCH_SIZE);
      if (batch.length === 0) {
        // Identification can move the last pending caption to waiting.
        // No successful write will follow to clear a previous outage.
        if (this._lastError && this.repo.mainUser && !this.repo.hasFailedCaptions()) this._lastError = null;
        await this.#sleep(IDLE_POLL_MS);
        continue;
      }
      let hadError = false;
      for (const item of batch) {
        if (this._stopRequested || !this.config.enrichEnabled || !this.config.captionWriteback) {
          break;
        }
        try {
          await this.pushOne(item);
          this._lastError = null;
        } catch (error) {
          hadError = true;
          this._lastError = sanitizeDiagnostic(error instanceof Error ? error.message : error, {
            secrets: configuredSecrets(this.config, this.immich),
          });
          if (isSystemicImmichError(error)) {
            // Includes an unclear answer from readPhoto. The rest of the batch waits too.
            this.repo.captionWritebackWait(item.assetId, this._lastError);
            break;
          }
          this.repo.captionWritebackFailure(item.assetId, this._lastError, { maxAttempts: MAX_ATTEMPTS });
        }
      }
      if (hadError) {
        await this.#sleep(ERROR_BACKOFF_MS);
      }
    }
  }

  async pushOne(item) {
    if (!this.config.enrichEnabled || !this.config.captionWriteback) return;
    const write = await beginPhotoWrite(this.repo, this.immich);
    if (!write.current() || !write.forOwner(this.repo.captionOwner(item.assetId))) return;
    const caption = typeof item.caption === 'string' ? item.caption.trim() : '';
    if (!caption) {
      this.repo.captionWritebackMark(item.assetId, { status: 'skipped', note: 'no caption' });
      return;
    }

    // Settings can point the client at another Immich at any moment. One
    // caption asks and writes to one Immich only, and stays queued if Settings
    // has moved on before the write, as it does when writing is paused or
    // shutdown has started.
    const immich = write.client;
    const mayWrite = () => this.config.enrichEnabled && this.config.captionWriteback && !this._stopRequested
      && write.current();

    const method = await immich.assetUpdateMethod();
    try {
      await this.#writeCaption(item, caption, { write, immich, method, mayWrite });
    } catch (error) {
      if (!refusesPatch(error)) throw error;
      // Nothing was written. PUT is a new write, so it starts with a new look
      // at the description.
      await this.#writeCaption(item, caption, { write, immich, method: 'PUT', mayWrite, repeated: true });
    }
  }

  async #writeCaption(item, caption, { write, immich, method, mayWrite, repeated = false }) {
    if (!mayWrite()) return;
    let photo;
    try {
      photo = await readPhoto(immich, item.assetId);
    } catch (error) {
      // The repeated look only prepares the PUT. Once that is off, its failure
      // says nothing about the caption and must not cost an attempt.
      if (repeated && !mayWrite()) return;
      throw error;
    }
    if (!mayWrite()) return;
    const { asset, missing } = photo;
    if (missing) {
      this.repo.captionWritebackMark(item.assetId, { status: 'skipped', note: PHOTO_NOT_SHOWN });
      return;
    }
    const owner = this.repo.rememberOwner(item.assetId, asset.ownerId);
    this.repo.rememberCaptionOwner(item.assetId, owner);
    if (!write.forOwner(owner || this.repo.captionOwner(item.assetId))) return;
    const current = String(asset?.exifInfo?.description ?? '').trim();
    if (current === caption) {
      // Already says what we'd write (e.g. from an earlier install).
      this.repo.captionWritebackMark(item.assetId, { status: 'written', writtenDescription: caption });
      return;
    }
    if (current && current !== String(item.writtenDescription ?? '').trim()) {
      this.repo.captionWritebackMark(item.assetId, { status: 'skipped', note: 'existing description kept' });
      return;
    }

    try {
      await immich.updateAsset(item.assetId, { description: caption }, { method });
    } catch (error) {
      if (!await refusedOtherOwner(error, write, item.assetId)) throw error;
      this.repo.captionWritebackMark(item.assetId, { status: 'failed', note: 'This photo belongs to another Immich account.' });
      return;
    }
    this.repo.captionWritebackMark(item.assetId, { status: 'written', writtenDescription: caption });
    this._sessionWritten += 1;
    if (this._sessionWritten % 500 === 0) {
      this.log(`caption writeback: ${this._sessionWritten} descriptions written since start`);
    }
  }

  #sleep(ms) {
    return new Promise((resolve) => {
      this._wake = resolve;
      const timer = setTimeout(() => {
        if (this._wake === resolve) {
          this._wake = null;
        }
        resolve();
      }, ms);
      timer.unref?.();
    });
  }
}
