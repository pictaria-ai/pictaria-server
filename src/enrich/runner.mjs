import { AiConnectionPaused } from '../ai/connections.mjs';
import { RequestGate } from '../ai/requestGate.mjs';
import { DEFAULT_MAX_RESPONSE_BYTES } from '../fetchWithTimeout.mjs';
import { ImageRoom } from './imageRoom.mjs';
import { stoppedMessage } from './requestLimitText.mjs';
import { timingErrorKind } from './timing.mjs';
import { beginPhotoWrite } from './photoWriters.mjs';
import { EnrichDiscovery } from './discovery.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { OutputValidationError, validateAiOutput } from './schema.mjs';
import { captureClient, captureRunConfiguration } from './runConfiguration.mjs';
export { buildUserPrompt } from './runConfiguration.mjs';
import { mapOutputToTags } from './mapTags.mjs';
import { ImmichClient, ImmichApiError, ORIGINAL_MAX_RESPONSE_BYTES, tagId, tagValue } from '../immich.mjs';
import { configuredSecrets, sanitizeDiagnostic } from '../diagnostics.mjs';
import { createTraversalBudget } from '../pagination.mjs';

// Batch enrichment orchestration: fetch assets from Immich, classify each
// image with a vision provider, validate against the taxonomy, and persist
// runs and tag decisions locally. Immich tag writes are opt-in (applyTags).

export function loadPrompts(promptsDir, promptVersion = 'v1') {
  return {
    systemPrompt: readFileSync(join(promptsDir, `${promptVersion}_system.txt`), 'utf8'),
    userTemplate: readFileSync(join(promptsDir, `${promptVersion}_user_template.txt`), 'utf8'),
  };
}

// maxBytes can tighten the download cap for every rendition, for example a
// provider's encoded-image limit or the referee's remaining group budget.
export async function fetchImage(immich, assetId, imageSource, { maxBytes = null, signal = null } = {}) {
  const options = { ...(maxBytes === null ? {} : { maxBytes }), ...(signal ? { signal } : {}) };
  const extra = Object.keys(options).length ? options : undefined;
  if (imageSource === 'original') {
    return immich.getAssetOriginal(assetId, extra);
  }
  const size = imageSource === 'thumbnail' ? 'thumbnail' : 'preview';
  // maxBytes applies to every source: a preview can be config-dependently
  // large in Immich, and budgeted callers (the referee's group ceiling)
  // need the download to abort rather than buffer past their cap.
  return immich.getAssetThumbnail(assetId, size, extra);
}

// Abort a run when this many photos fail before anything succeeds — that
// pattern means the provider is down (e.g. LM Studio's server not started),
// not that the photos are hard.
const PROVIDER_DOWN_FAILURE_LIMIT = 8;
export const PROVIDER_OVERLOAD_RETRY_LIMIT = 2;
export const PROVIDER_RETRY_AFTER_CAP_MS = 5 * 60000;
const PROVIDER_RETRY_AFTER_MIN_MS = 1000;
const PROVIDER_OVERLOAD_EXHAUSTION_LIMIT = 2;
const PROVIDER_OVERLOAD_FALLBACK_MS = [15000, 30000];
const RETRY_CANCEL_POLL_MS = 250;
const MAX_ENRICH_TRAVERSAL_WINDOWS = 1_000;
const MAX_ENRICH_TRAVERSAL_ITEMS = 100_000;
const ENRICH_TRAVERSAL_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_TARGETED_ASSETS = 10_000;

// Environment failures (provider outage, Immich downtime) record as
// 'failed_infra', which never counts toward an asset's permanent failure
// allowance — only failures the provider pinned on this request's content do.
// Rerunning a job after an outage therefore retries every affected asset.
function isInfrastructureFailure(error) {
  if (error?.name === 'ProviderRequestError') {
    return error.infrastructure === true;
  }
  if (error?.name === 'ImmichApiError') {
    // A 4xx from Immich is about this asset (deleted, bad id); a network
    // failure (status null) or 5xx is Immich's problem.
    return error.status === null || error.status === 429 || error.status >= 500;
  }
  return false;
}

const LOCAL_RETRY_SUFFIX =
  '\n\nLocal retry instructions: return only the strongest, clearly visible tags. ' +
  'Use no more than 20 candidate_tags and no more than 6 exclusion_reasons. ' +
  'Do not include weak, speculative, duplicate, or near-duplicate tags. ' +
  'Keep each reason short. Return only caption text in caption and short_caption: ' +
  'do not prefix either value with "Full caption:" or "Short caption:", and do not use caption placeholder text.';

class RetryWaitCancelledError extends Error {
  constructor() {
    super('cancellation requested during provider retry wait');
    this.name = 'RetryWaitCancelledError';
  }
}

function isRetryableProviderOverload(error) {
  return error?.name === 'ProviderRequestError' && error.connectionReason !== 'configuration'
    && (error.status === 429 || error.status === 503);
}

function overloadRetryDelay(error, retryIndex) {
  if (Number.isFinite(error?.retryAfterMs) && error.retryAfterMs >= 0) {
    return Math.max(PROVIDER_RETRY_AFTER_MIN_MS, Math.min(error.retryAfterMs, PROVIDER_RETRY_AFTER_CAP_MS));
  }
  return PROVIDER_OVERLOAD_FALLBACK_MS[Math.min(retryIndex, PROVIDER_OVERLOAD_FALLBACK_MS.length - 1)];
}

function formatRetryDelay(ms) {
  if (ms >= 60000 && ms % 60000 === 0) return `${ms / 60000}m`;
  return `${Math.max(0, Math.round(ms / 1000))}s`;
}

async function waitForRetry(ms, { shouldStop, sleep }) {
  let remaining = ms;
  while (remaining > 0) {
    if (shouldStop()) return false;
    const chunk = Math.min(remaining, RETRY_CANCEL_POLL_MS);
    await sleep(chunk);
    remaining -= chunk;
  }
  return !shouldStop();
}

export async function analyzeWithValidationRetry(provider, image, {
  systemPrompt,
  userPrompt,
  jsonSchema,
  taxonomy,
  log = () => {},
  shouldStop = () => false,
  retrySleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  overloadRetryLimit = PROVIDER_OVERLOAD_RETRY_LIMIT,
  onProviderResponse = () => {},
  onSubmit = null,
  signal = null,
  photoTiming = null,
  aiSession = null,
  aiConnections = null,
}) {
  const prompts = [userPrompt];
  // Every local provider (local_*), plus generic endpoints that explicitly
  // opt in, earns one retry with stricter instructions before a validation
  // failure is recorded. The generic endpoint may be remote, but its primary
  // use is small operator-hosted servers such as llama.cpp.
  if (provider.providerName?.startsWith('local_') || provider.retryValidationOnce === true) {
    prompts.push(`${userPrompt}${LOCAL_RETRY_SUFFIX}`);
  }

  let lastError = null;
  let overloadRetryCount = 0;
  for (let attemptIndex = 0; attemptIndex < prompts.length; attemptIndex += 1) {
    while (true) {
      let recoveringConnection = false;
      try {
        const analyze = async () => {
          const submit = () => {
            onSubmit?.();
            return provider.analyzeImage(image, {
              systemPrompt,
              userPrompt: prompts[attemptIndex],
              jsonSchema,
              signal,
            });
          };
          // Read inside the scheduled turn, directly before synchronous
          // admission. A failed recovery must stop this run, not wait out the
          // longer cooldown or consume another photo as a provider probe.
          recoveringConnection = aiConnections?.status(provider).state === 'recovery-ready';
          const result = await (aiConnections ? aiConnections.run(provider, submit) : submit());
          // A completed provider response proves a persistent 429/503 wave has
          // ended even if local schema validation later rejects its content.
          onProviderResponse();
          const normalized = validateAiOutput(result.normalizedOutput, taxonomy);
          const decisions = mapOutputToTags(normalized, taxonomy);
          return { result, normalized, decisions, retryCount: attemptIndex + overloadRetryCount };
        };
        const request = () => {
          if (shouldStop() || signal?.aborted) throw new RetryWaitCancelledError();
          return photoTiming ? photoTiming.analyze(analyze, aiConnections?.onStatus) : analyze();
        };
        return await (aiSession ? aiSession.run(request) : request());
      } catch (error) {
        if (isRetryableProviderOverload(error) && overloadRetryCount < overloadRetryLimit
            && (!aiConnections || (!recoveringConnection && overloadRetryCount < 1
              && aiConnections.status(provider).state === 'cooldown'))) {
          const retryIndex = overloadRetryCount;
          overloadRetryCount += 1;
          const delay = aiConnections
            ? Math.max(0, aiConnections.status(provider).retryAt - aiConnections.limits.now())
            : overloadRetryDelay(error, retryIndex);
          // Keep the full provider deadline, but do not occupy this Enrich run
          // for a long quota wait. Its queue item remains for a later run.
          if (aiConnections && delay > PROVIDER_RETRY_AFTER_CAP_MS) throw error;
          log(`${error.status} — retrying in ${formatRetryDelay(delay)} (${overloadRetryCount}/${overloadRetryLimit})`);
          if (!await waitForRetry(delay, { shouldStop, sleep: retrySleep })) {
            throw new RetryWaitCancelledError();
          }
          continue;
        }
        if (!(error instanceof OutputValidationError)) {
          throw error;
        }
        lastError = error;
        if (attemptIndex + 1 < prompts.length) {
          log(`retrying with stricter local prompt after validation failure: ${error.message}`);
        }
        break;
      }
    }
  }
  throw lastError ?? new Error('model analysis did not run');
}

export async function runBatch(options) {
  const timingSession = { id: options.timingRunId ?? null, discovery: null };
  let outcome = 'failed';
  try {
    const result = await executeBatch({ ...options, timingSession });
    outcome = options.shouldStop?.() || options.signal?.aborted ? 'cancelled' : 'finished';
    return result;
  } finally {
    if (timingSession.discovery) {
      options.log?.(timingSession.discovery.summary());
      timingSession.discovery.close();
    }
    if (timingSession.id !== null && options.timingRunId == null) {
      options.repo.timings.finishRun(timingSession.id, outcome);
    }
  }
}

async function executeBatch({
  immich,
  repo,
  provider,
  taxonomy,
  systemPrompt,
  userTemplate,
  limit = 5,
  offset = 0,
  assetIds = null,
  skipAi = false,
  reprocess = false,
  skipAnySuccessful = false,
  maxAnalyzed = null,
  maxFailuresPerAsset = 2,
  retryFailureLimited = false,
  imageSource = 'preview',
  promptVersion = 'v1',
  applyTags = false,
  dryRun = true,
  listForReview = false,
  syncAiTags = false,
  onTagsQueued = () => {},
  captionWriteback = false,
  shouldStop = () => false,
  log = () => {},
  now = Date.now,
  retrySleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  signal = null,
  configuration = null,
  timingSession,
  aiSession = null,
  aiConnections = null,
  requestLimit = 1,
  onRequestGate = () => {},
  report = null,
}) {
  immich = captureClient(immich);
  if (provider) provider = captureClient(provider);
  if (provider && aiConnections && ['paused', 'cooldown'].includes(aiConnections.status(provider).state)) {
    aiConnections.assertAvailable(provider);
  }
  const diagnosticSecrets = configuredSecrets(immich, provider);
  if (maxAnalyzed !== null && maxAnalyzed < 1) {
    throw new Error('maxAnalyzed must be greater than 0');
  }
  if (offset < 0) {
    throw new Error('offset must be 0 or greater');
  }
  if (reprocess && skipAnySuccessful) {
    throw new Error('reprocess and skipAnySuccessful cannot be used together');
  }
  if (maxFailuresPerAsset < 0) {
    throw new Error('maxFailuresPerAsset must be 0 or greater');
  }

  if (assetIds) {
    assetIds = dedupeAssetIds(assetIds);
    if (assetIds.length > MAX_TARGETED_ASSETS) {
      throw new Error(`assetIds must contain ${MAX_TARGETED_ASSETS} or fewer unique entries`);
    }
  }

  // The CLI/direct path gets the same immutable contract as server runs.
  // Queue runs arrive with the configuration used before slice resolution.
  if (!skipAi) {
    configuration ??= captureRunConfiguration({
      provider, taxonomy, systemPrompt, userTemplate, promptVersion, imageSource,
      processing: {
        limit, offset, maxAnalyzed, reprocess,
        skipAnySuccessful, maxFailuresPerAsset, retryFailureLimited,
        applyTags, dryRun, listForReview, captionWriteback,
      },
    });
    taxonomy = configuration.taxonomy;
    systemPrompt = configuration.systemPrompt;
    imageSource = configuration.snapshot.inference.image.source;
    repo.saveRunConfiguration(configuration);
    timingSession.id ??= repo.timings?.startRun(configuration) ?? null;
  }

  let gate = null;
  // Above 1 another photo can end the run while this one is looked up.
  const ended = () => shouldStop() || gate?.closed === true;

  // A budgeted whole-library sweep uses a durable inventory. Explicit offsets,
  // metadata-only CLI scans, and custom list-only adapters retain their bounded
  // window semantics; targeted queue/retry runs keep their existing path.
  const discovery = !assetIds && !skipAi && offset === 0 && maxAnalyzed !== null && immich instanceof ImmichClient
    ? new EnrichDiscovery(repo, immich, { shouldStop: ended, log, maxValidations: Math.max(10000, maxAnalyzed + 1000) }) : null;
  timingSession.discovery = discovery;
  if (discovery) await discovery.prepare();

  // Only Immich traversal time belongs to this deadline. Provider inference
  // can legitimately take minutes per photo and must not make the next
  // otherwise-healthy metadata window look like a stalled traversal.
  let traversalFetchElapsedMs = 0;
  const traversal = createTraversalBudget({
    label: 'Immich enrichment scan',
    maxPages: assetIds ? Math.ceil(Math.max(1, assetIds.length) / 8) : MAX_ENRICH_TRAVERSAL_WINDOWS,
    maxItems: assetIds ? MAX_TARGETED_ASSETS : MAX_ENRICH_TRAVERSAL_ITEMS,
    timeoutMs: ENRICH_TRAVERSAL_TIMEOUT_MS,
    now: () => traversalFetchElapsedMs,
  });
  const chargeImmichFetch = async (work) => {
    const startedAt = now();
    try {
      return await work();
    } finally {
      traversalFetchElapsedMs += Math.max(0, now() - startedAt);
    }
  };
  const seenAssetIds = new Set();

  const fetchWindow = async (windowOffset) => {
    let fetched;
    if (discovery) {
      const asset = await discovery.next({ runKey: configuration.runKey, skipAnySuccessful, reprocess, maxFailuresPerAsset });
      fetched = asset ? [asset] : [];
    } else if (assetIds) {
      const targeted = await fetchAssetsChunked(immich, assetIds, {
        shouldStop,
        traversal,
        chargeImmichFetch,
      });
      fetched = targeted.assets;
      log(
        `fetched ${fetched.length} image assets (targeted)`
        + (targeted.missingIds.length > 0 ? `; skipped ${targeted.missingIds.length} no longer in Immich` : ''),
      );
      // Stamp the confirmed-gone ids so their old failure rows stop feeding
      // the retry strip; upsertAsset un-stamps any photo that reappears.
      repo.markAssetsMissing(targeted.missingIds);
    } else {
      if (ended()) return { assets: [], fetchedCount: 0, stopped: true };
      traversal.beginPage();
      fetched = await chargeImmichFetch(
        () => immich.listImageAssets({ limit, offset: windowOffset, shouldStop: ended }),
      );
      traversal.recordItems(fetched.length);
      log(`fetched ${fetched.length} image assets starting at offset ${windowOffset}`);
    }
    const uniqueAssets = fetched.filter((asset) => {
      if (seenAssetIds.has(asset.id)) return false;
      seenAssetIds.add(asset.id);
      return true;
    });
    for (const asset of uniqueAssets) {
      repo.upsertAsset(asset);
    }
    return { assets: uniqueAssets, fetchedCount: fetched.length, stopped: ended() };
  };

  let windowOffset = offset;
  let window = await fetchWindow(windowOffset);
  let assets = window.assets;

  if (skipAi) {
    log('skipped AI analysis; persisted asset rows only');
    return { counters: emptyCounters(), assetDecisions: {}, listedForReview: 0 };
  }

  const { userPrompt, jsonSchema, runKey } = configuration;

  const assetDecisions = {};
  const recordSkip = reason => repo.timings?.skip(timingSession.id, reason);
  const counters = report?.counters ?? emptyCounters();
  let analyzed = 0;
  let scanned = 0;
  let stopped = false;
  let listedForReview = 0;
  let infraFailed = 0;
  // A persistent quota/outage must not multiply the per-photo wait across
  // the provider-down circuit breaker's first eight failures. After two
  // photos exhaust both overload retries without any provider success, keep
  // making one ordinary attempt per photo but skip further waits. The first
  // success proves recovery and re-enables the polite retry policy.
  let exhaustedOverloadPhotos = 0;
  let overloadRetriesSuppressed = false;
  const stopEarly = (message) => {
    if (!stopped) log(message);
    stopped = true;
  };
  const noteProviderResponse = () => {
    if (overloadRetriesSuppressed) {
      log('provider responded — overload retries re-enabled');
    }
    exhaustedOverloadPhotos = 0;
    overloadRetriesSuppressed = false;
  };

  // Above 1, this one object decides when a photo may send its request. At 1
  // there is none, and each photo uses the scheduler session by itself.
  gate = requestLimit > 1 && aiSession && aiConnections
    ? new RequestGate({ session: aiSession, connections: aiConnections, provider, limit: requestLimit }) : null;
  const room = gate ? new ImageRoom(Math.min(provider.maxImageBytes ?? Infinity,
    imageSource === 'original' ? ORIGINAL_MAX_RESPONSE_BYTES : DEFAULT_MAX_RESPONSE_BYTES)) : null;
  if (gate) {
    onRequestGate(gate);
    signal?.addEventListener('abort', () => gate.close(), { once: true });
    if (signal?.aborted) gate.close();
  }

  // Only a stopped job asks for this count. A partial fetch or one page
  // of a budgeted scan cannot tell us how many eligible photos are left.
  if (report && !window.stopped && (discovery || assetIds || maxAnalyzed === null)) {
    report.selectionSize = () => {
      if (discovery) {
        // Live validation may have rejected the last candidates while
        // other requests were open. Use only the buffer still in hand.
        return !discovery.reconciled && analyzed + discovery.buffer.length >= maxAnalyzed ? maxAnalyzed : null;
      }
      // Fixed selections can include already enriched photos, especially
      // on re-open. Check only the unvisited part, locally, after the stop.
      const skipped = counters.skippedSuccessful + counters.skippedFailureLimit + counters.skippedDiscarded;
      if (analyzed + skipped === assets.length || analyzed === maxAnalyzed) return analyzed;
      const tail = assets.slice(analyzed + skipped).map(asset => asset.id);
      const { needy } = repo.assetIdsNeedingWork(tail, { runKey, skipAnySuccessful, maxFailuresPerAsset });
      return Math.min(analyzed + needy.size, maxAnalyzed ?? assets.length);
    };
  }

  // The one place that picks photos. Every worker asks this generator, and a
  // generator answers one call at a time, so no photo is handed out twice.
  async function* selectPhotos() {
    while (true) {
      const scanTotal = discovery ? maxAnalyzed : scanned + assets.length;
      for (const [index, asset] of assets.entries()) {
        if (shouldStop()) {
          log('stopping early: cancellation requested');
          stopped = true;
          break;
        }
        const assetId = asset.id;
        const position = `[${scanned + index + 1}/${scanTotal}]`;

        if (skipAnySuccessful && repo.hasAnySuccessfulRun(assetId)) {
          counters.skippedSuccessful += 1;
          recordSkip('already_succeeded');
          // Explicit targeted selections may still send existing results to Curate.
          if (assetIds && listForReview) listedForReview += repo.reviewListAdd([assetId], 'enrich');
          continue;
        }
        if (!reprocess && repo.hasSuccessfulRun({ assetId, ...runKey })) {
          counters.skippedSuccessful += 1;
          recordSkip('already_succeeded');
          if (assetIds && listForReview) listedForReview += repo.reviewListAdd([assetId], 'enrich');
          continue;
        }
        // A human discard is unconditional — it holds even for retry runs
        // and reprocessing; Restore is the one door back in.
        if (repo.isAssetDiscarded(assetId)) {
          counters.skippedDiscarded += 1;
          recordSkip('human_discard');
          log(`${position} skipping ${assetId}; discarded from enrichment`);
          continue;
        }
        if (
          !reprocess &&
          maxFailuresPerAsset > 0 &&
          repo.failureCount({ assetId, ...runKey }) >= maxFailuresPerAsset
        ) {
          counters.skippedFailureLimit += 1;
          recordSkip('failure_limit');
          log(`${position} skipping ${assetId}; reached ${maxFailuresPerAsset} failed run(s)`);
          continue;
        }
        if (maxAnalyzed !== null && analyzed >= maxAnalyzed) {
          log(`stopped after ${analyzed} analyzed asset(s)`);
          stopped = true;
          break;
        }

        analyzed += 1;
        yield { assetId, position };
        if (stopped) break;
      }
      scanned += assets.length;

      // A window is only a page of the scan, not the unit of work: while an
      // analysis budget remains unfilled, keep fetching the next window. Without
      // a budget (or with targeted assetIds), one window is the whole request.
      if (stopped || window.stopped || assetIds || maxAnalyzed === null || analyzed >= maxAnalyzed) {
        break;
      }
      if (!discovery && window.fetchedCount < limit) {
        log(`no more assets to scan; analyzed ${analyzed} of ${maxAnalyzed} requested`);
        break;
      }
      windowOffset += window.fetchedCount;
      window = await fetchWindow(windowOffset);
      assets = window.assets;
      if (window.fetchedCount === 0) {
        if (!gate?.closed) log(`no more assets to scan; analyzed ${analyzed} of ${maxAnalyzed} requested`);
        break;
      }
    }
  }

  const processPhoto = async ({ assetId, position }, space) => {
    const seat = gate?.seat();
    // Results of several photos mix in the log, so each says which it is.
    const which = gate ? ` ${position}` : '';
    const photoTiming = repo.timings?.startPhoto(timingSession.id, assetId);
    let photoOutcome = 'failed';
    let photoErrorKind = null;
    let processingRunId = null;
    let submitted = false;
    let stage = 'download';
    counters.analyzed += 1;
    log(`${position} analyzing ${assetId}`);
    // Above 1 a refused request ends the run instead of waiting.
    const overloadRetryLimit = gate || overloadRetriesSuppressed ? 0 : PROVIDER_OVERLOAD_RETRY_LIMIT;
    try {
      let image;
      // Preserve the existing original → preview fallback. A provider with
      // a tighter image-byte ceiling also bounds previews and may degrade
      // once more to thumbnail, before any paid request is made.
      const sources = imageSource === 'original' ? ['original', 'preview'] : [imageSource];
      if (provider.maxImageBytes && imageSource !== 'thumbnail') sources.push('thumbnail');
      for (const [rung, source] of sources.entries()) {
        if (shouldStop()) break;
        try {
          image = await fetchImage(immich, assetId, source, {
            maxBytes: provider.maxImageBytes ?? null, signal: gate ? signal : null,
          });
          break;
        } catch (fetchError) {
          // Size alone should not consume an allowance when a smaller
          // rendition is available. Never retry other download failures.
          const next = sources[rung + 1];
          if (fetchError?.name !== 'ResponseTooLargeError' || !next) throw fetchError;
          log(`${position} ${source} for ${assetId} exceeds the download cap; using ${next}`);
        }
      }
      space?.loaded(image?.data.length);
      // At a limit of 1 the download does not take the run's abort signal. If
      // Cancel arrived while the image was downloading, stop here rather than
      // manufacturing a provider cancellation for a request never sent.
      if (shouldStop()) {
        photoOutcome = 'cancelled';
        stopEarly('stopping early: cancellation requested after image download');
        return;
      }
      stage = 'provider';
      const { normalized, decisions, retryCount } = await analyzeWithValidationRetry(
        provider,
        { data: image.data, mimeType: image.contentType, assetId },
        {
          systemPrompt,
          userPrompt,
          jsonSchema,
          taxonomy,
          log: gate ? message => log(`  ${message}${which}`) : log,
          shouldStop,
          retrySleep,
          overloadRetryLimit,
          // Count a photo once, even if it waits for a retry or is still
          // open at shutdown. A download or denied turn never gets here.
          onSubmit: () => {
            if (report && !submitted) report.pending++;
            submitted = true;
          },
          onProviderResponse: noteProviderResponse,
          signal,
          photoTiming,
          aiSession: seat?.session ?? aiSession,
          aiConnections: seat?.connections ?? aiConnections,
        },
      );
      // One transaction: a run may never read as 'succeeded' without its
      // tags, caption index, review listing, and caption-writeback marker.
      // A failure at any write rolls the whole asset back to unprocessed.
      stage = 'persistence';
      listedForReview += repo.transaction(() => {
        processingRunId = repo.recordProcessingRun({
          assetId,
          ...runKey,
          status: 'succeeded',
          normalizedOutput: normalized,
        });
        repo.replaceAssetTags({
          assetId,
          decisions,
          model: provider.modelName,
          taxonomyVersion: taxonomy.version,
        });
        if (syncAiTags) repo.aiTagSync.enqueue(assetId, processingRunId);
        let listed = 0;
        if (listForReview) {
          // "Send to Curate" on: each photo joins the review queue as it
          // finishes, so Curate fills while a long run is still going. Only
          // enriched photos are ever listed — failures stay with the queue
          // item and re-enter when a later run enriches them.
          listed = repo.reviewListAdd([assetId], 'enrich');
        }
        if (captionWriteback && typeof normalized.caption === 'string' && normalized.caption.trim()) {
          repo.captionWritebackEnqueue([assetId]);
        }
        return listed;
      });
      if (syncAiTags) {
        // Waking is best effort; the durable worker also polls after restart.
        try { onTagsQueued(); } catch {}
        log('  AI tags queued for Immich');
      }
      photoOutcome = 'succeeded';
      assetDecisions[assetId] = decisions;
      counters.succeeded += 1;
      if (report && submitted) report.pending--;
      counters.retried += retryCount;
      log(`  tags${which}: ${decisions.map((decision) => decision.tag).join(', ') || '(none)'}`);
      log(`  caption${which}: ${typeof normalized.caption === 'string' && normalized.caption ? normalized.caption : '(none)'}`);
    } catch (error) {
      // Above 1 a photo can be left unsent because another one stopped the
      // run, and Cancel ends a download. Neither is a failed photo.
      if (gate && (error?.code === 'ai_schedule_cancelled' ? !shouldStop() : stage === 'download' && signal?.aborted)) {
        photoOutcome = 'cancelled';
        stopped = true;
        return;
      }
      photoErrorKind = stage === 'provider' ? timingErrorKind(error) : `${stage}_error`;
      if (error?.cancelled || error instanceof RetryWaitCancelledError) photoOutcome = 'cancelled';
      if (error instanceof RetryWaitCancelledError || error?.code === 'ai_schedule_cancelled') {
        stopEarly(error?.code === 'ai_schedule_cancelled'
          ? 'stopping early: cancellation requested while waiting for an AI turn'
          : 'stopping early: cancellation requested during provider retry wait');
        return;
      }
      // Denied work was never submitted. Keep it queued without a failed-photo strike.
      if (error instanceof AiConnectionPaused) throw error;
      const cancelledMidRequest = error?.name === 'ProviderRequestError' && error.cancelled === true;
      if (overloadRetryLimit > 0 && isRetryableProviderOverload(error)) {
        exhaustedOverloadPhotos += 1;
        if (exhaustedOverloadPhotos >= PROVIDER_OVERLOAD_EXHAUSTION_LIMIT) {
          overloadRetriesSuppressed = true;
          log(
            `provider remained overloaded after retries on ${exhaustedOverloadPhotos} photos — `
            + 'skipping further overload waits until a request succeeds',
          );
        }
      }
      const infrastructure = isInfrastructureFailure(error)
        || (stage === 'provider' && aiConnections && (seat ? seat.problem() !== null
          : ['paused', 'cooldown'].includes(aiConnections.status(provider).state)));
      const diagnostic = sanitizeDiagnostic(error instanceof Error ? error.message : error, {
        secrets: diagnosticSecrets,
      });
      processingRunId = repo.recordProcessingRun({
        assetId,
        ...runKey,
        status: infrastructure ? 'failed_infra' : 'failed',
        error: diagnostic,
      });
      counters.failed += 1;
      if (report && submitted) {
        report.pending--;
        if (infrastructure && stage === 'provider') {
          if (cancelledMidRequest || error?.timeout || error?.status == null) report.interrupted++;
          else report.refused++;
        }
      }
      if (infrastructure) {
        infraFailed += 1;
      }
      if (cancelledMidRequest) {
        log(`${position} cancelled mid-request; photo will retry next run`);
        stopped = true;
        return;
      }
      log(`  failed${which}: ${diagnostic}`);
      // A shared connection failure stops the run, retaining its queue item.
      // Do not discover a dead provider again on each remaining photo.
      // Above 1 the stored problem decides, not the clock: a short wait can
      // run out while the other open requests finish.
      if (seat) { if (seat.problem()) throw new AiConnectionPaused(seat.problem()); }
      else if (stage === 'provider' && aiConnections) aiConnections.assertAvailable(provider);
      // Every photo failing from the start means the provider is down or
      // misconfigured, not that the photos are hard — stop before burning
      // a per-asset failure strike on the whole slice. A retry batch is
      // known-hard photos, so content failures are the expected outcome
      // there: in retry mode only infrastructure failures (unreachable,
      // 5xx) count toward the abort, keeping dead-provider protection
      // without tripping on the photos being themselves.
      const abortFailures = retryFailureLimited ? infraFailed : counters.failed;
      if (counters.succeeded === 0 && abortFailures >= PROVIDER_DOWN_FAILURE_LIMIT) {
        throw new Error(
          `the first ${counters.failed} photos all failed — the provider looks unreachable or misconfigured `
          + `(last error: ${diagnostic}). `
          + 'Nothing succeeded, so the job can simply be run again once the provider is back.',
        );
      }
    } finally {
      photoTiming?.finish(photoOutcome, photoErrorKind, processingRunId ?? null);
    }
  };

  // One photo at a time until the first success, so an unreachable provider
  // costs no more than before. Then as many workers as the limit allows.
  const photos = selectPhotos();
  const workers = [];
  let fatal = null;
  const work = async () => {
    try {
      while (!stopped && !fatal) {
        const space = await room?.enter();
        try {
          const next = stopped || fatal ? { done: true } : await photos.next();
          // The run may have ended while the next photo was looked up.
          if (next.done || stopped || fatal) return;
          await processPhoto(next.value, space);
        } finally { space?.leave(); }
        while (gate && counters.succeeded > 0 && !stopped && !fatal && workers.length < requestLimit) workers.push(work());
      }
    } catch (error) {
      fatal ??= error;
      gate?.close();
    }
  };
  workers.push(work());
  for (const worker of workers) await worker;
  gate?.close();
  // Requests that were still open may have met something worse than the
  // problem that stopped the run, such as a rejected key.
  if (fatal instanceof AiConnectionPaused && gate?.problem) {
    // Name the number only when several requests were really open and one of
    // them met the problem, not a connection check in between.
    const several = gate.problem.state === 'cooldown' && gate.peak > 1 && !(gate.cause instanceof AiConnectionPaused);
    fatal = new AiConnectionPaused(gate.problem, several ? stoppedMessage(provider.providerName, requestLimit, gate.cause) : undefined);
  }
  fatal ??= gate?.fault ?? null;
  if (fatal) throw fatal;

  if (!stopped && !window.stopped && analyzed === 0 && !counters.skippedFailureLimit && !counters.skippedDiscarded) {
    log(discovery ? 'No eligible photos found in the current inventory; periodic reconciliation checks for changes.' : 'No photos needed enrichment in the scanned selection.');
  }

  if (applyTags && !dryRun) {
    // Standalone callers can still opt into inline publication. The Server
    // normally uses only the outbox. Keep inaccessible work there as well.
    const write = await beginPhotoWrite(repo, immich);
    const writable = {};
    for (const [id, decisions] of Object.entries(assetDecisions)) {
      if (write.current() && write.forOwner(repo.assetOwner(id))) writable[id] = decisions;
      else if (!syncAiTags) {
        const run = repo.db.prepare('SELECT run_id FROM latest_success WHERE asset_id=?').get(id);
        if (run) repo.aiTagSync.enqueue(id, run.run_id);
      }
    }
    await syncTagDecisions(write.client, writable);
    log('finished the writable tag requests');
  } else if (syncAiTags) {
    log('AI tag sync continues in the background; see Immich tag sync on Enrich.');
  } else {
    log('dry run complete; no Immich tags were written');
  }

  return { counters, assetDecisions, listedForReview };
}

export async function syncTagDecisions(immich, assetDecisions) {
  const allTags = [...new Set(Object.values(assetDecisions).flat().map((decision) => decision.tag))].sort();
  if (allTags.length === 0) {
    return;
  }
  const tagIds = await ensureImmichTagIds(immich, allTags);
  for (const [assetId, decisions] of Object.entries(assetDecisions)) {
    const ids = decisions.map((decision) => tagIds[decision.tag]).filter(Boolean);
    if (ids.length > 0) {
      await immich.tagAssetsBulk({ assetIds: [assetId], tagIds: ids });
    }
  }
}

export async function ensureImmichTagIds(immich, tags) {
  const existing = tagMap(await immich.listTags());
  const missing = tags.filter((tag) => !(tag in existing));
  if (missing.length > 0) {
    Object.assign(existing, tagMap(await immich.upsertTags(missing)));
  }
  if (tags.some((tag) => !(tag in existing))) {
    // A successful upsert can leave IDs unresolved. Re-read once instead of
    // using single-tag creation, which rejects hierarchical names in Immich 3.2.
    Object.assign(existing, tagMap(await immich.listTags()));
  }
  const unresolved = tags.filter((tag) => !(tag in existing));
  if (unresolved.length > 0) {
    throw new Error(`Unable to resolve Immich tag IDs for: ${JSON.stringify(unresolved)}`);
  }
  return Object.fromEntries(tags.map((tag) => [tag, existing[tag]]));
}

function tagMap(tagResponses) {
  const mapping = {};
  for (const response of tagResponses) {
    const value = tagValue(response);
    const identifier = tagId(response);
    if (value && identifier) {
      mapping[value] = identifier;
    }
  }
  return mapping;
}

// Targeted runs can carry ~1000 ids; fetch metadata with bounded concurrency
// instead of one burst of parallel requests against Immich. Targeted ids can
// be stale — a slice or failure history captured a photo since deleted from
// Immich — so a missing asset is skipped and counted, never allowed to
// reject the whole batch before any analysis starts.
async function fetchAssetsChunked(
  immich,
  assetIds,
  {
    concurrency = 8,
    shouldStop = () => false,
    traversal,
    chargeImmichFetch = async (work) => work(),
  } = {},
) {
  const fetched = [];
  const missingIds = [];
  for (let start = 0; start < assetIds.length; start += concurrency) {
    if (shouldStop()) break;
    const chunk = assetIds.slice(start, start + concurrency);
    traversal?.beginPage();
    const results = await chargeImmichFetch(
      () => Promise.all(chunk.map(async (assetId) => {
        try {
          return { assetId, asset: await immich.getAsset(assetId) };
        } catch (error) {
          if (
            error instanceof ImmichApiError &&
            (error.status === 404 || (error.status === 400 && /not found|invalid/i.test(error.message)))
          ) {
            return { assetId, asset: null };
          }
          throw error;
        }
      })),
    );
    traversal?.recordItems(chunk.length);
    for (const result of results) {
      if (result.asset) {
        fetched.push(result.asset);
      } else {
        missingIds.push(result.assetId);
      }
    }
  }
  return { assets: fetched, missingIds };
}

function dedupeAssetIds(values) {
  const seen = new Set();
  const ids = [];
  for (const value of values) {
    const id = String(value ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

export function emptyCounters() {
  return {
    analyzed: 0,
    succeeded: 0,
    failed: 0,
    retried: 0,
    skippedSuccessful: 0,
    skippedFailureLimit: 0,
    skippedDiscarded: 0,
  };
}
