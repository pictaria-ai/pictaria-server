import { connectionMessage } from '../ai/connections.mjs';
import { awaitDrain } from '../lifecycle.mjs';
import { runBatch, loadPrompts, emptyCounters } from './runner.mjs';
import { createProvider } from './providers.mjs';
import { captureClient, captureRunConfiguration } from './runConfiguration.mjs';
import { configuredSecrets, sanitizeDiagnostic } from '../diagnostics.mjs';

// Single-flight enrichment job runner for the server: one run at a time,
// live progress counters, a bounded log tail, and cancellation that aborts
// provider requests while remaining cooperative at Immich boundaries.

const LOG_TAIL_LIMIT = 500;

function terminalCounters(report, status) {
  const { counters, refused, interrupted, pending, selectionSize } = report;
  report.selectionSize = null; // Release the batch's selection after this snapshot.
  if (status === 'finished') return { ...counters };

  // Keep the raw failed count for retry lookup and the runner's stop rule.
  // A sent photo without a result at the cutoff has no failure row.
  const stopped = { failed: counters.failed - refused - interrupted, refused, interrupted: interrupted + pending };
  let selected;
  try { selected = selectionSize?.(); }
  catch { /* A failed eligibility lookup must not lose the run's other counts. */ }
  const accounted = counters.succeeded + counters.failed + pending;
  if (selected != null && selected > accounted) stopped.notStarted = selected - accounted;
  return { ...counters, stopped };
}

export class EnrichJobRunner {
  constructor({ repo, immich, taxonomy, config, profiles = null, onTagsQueued = () => {}, aiScheduler = null, aiConnections = null }) {
    this.repo = repo;
    this.immich = immich;
    this.taxonomy = taxonomy;
    this.config = config;
    this.profiles = profiles;
    this.onTagsQueued = onTagsQueued;
    this.aiScheduler = aiScheduler;
    this.aiConnections = aiConnections;
    this.activeProvider = null;
    this.aiSession = null;
    this.requestGate = null; // only while a run may send several requests
    this.reached = null; // likewise: how far that run has come
    this.state = idleState();
    this.runPromise = null;
    this.runLifecycle = null;
    // Queue runs resolve their Immich slice before start(). Reserve the
    // single-flight slot across that await so schedulers and other callers
    // cannot claim the model in the gap.
    this.reserved = false;
    this.sourceGeneration = 0;
    // One-way shutdown latch: a request landing during the drain window
    // must not start a run nobody will drain or record.
    this.stopped = false;
  }

  status() {
    let aiConnection = null;
    if (this.aiConnections) {
      try {
        aiConnection = this.aiConnections.status(this.state.running ? this.activeProvider : this.#resolveProvider(this.state.provider).provider);
        aiConnection.message = connectionMessage(aiConnection);
      } catch { aiConnection = { state: 'not-configured', reason: 'configuration',
        message: 'Not configured. Complete the saved AI provider and model settings.' }; }
    }
    return {
      ...this.state,
      ...(this.state.aiRequests ? { aiRequests: { ...this.state.aiRequests, open: this.requestGate?.open ?? 0 } } : {}),
      aiConnection,
      scheduling: this.aiSession?.status() ?? { state: 'idle', reason: null },
      activeProfile: this.profiles?.list().find(p => p.isActive) ?? null,
      log: [...this.state.log],
      defaults: { provider: this.config.defaultProvider, imageSource: this.config.imageSource, profileId: this.profiles?.list().find(p => p.isActive)?.id ?? null },
      available: availableProviders(this.config),
    };
  }

  isRunning() {
    return this.state.running;
  }

  isBusy() {
    return this.state.running || this.reserved;
  }

  reserve(options = {}) {
    if (this.stopped) {
      throw new Error('The server is shutting down.');
    }
    if (this.isBusy()) {
      throw new Error('An enrichment run is already in progress.');
    }
    const execution = this.#prepare(options);
    const generation = this.sourceGeneration;
    this.reserved = true;
    let active = true;
    const assertActive = () => {
      if (!active || !this.reserved || this.stopped || generation !== this.sourceGeneration) {
        throw new Error('The enrichment reservation ended or the Immich connection changed; start the job again.');
      }
    };
    return {
      immich: execution.immich,
      assertActive,
      needsWorkFilter: () => this.#filterFor(execution),
      recordCoveredResolution: (result) => {
        assertActive();
        return this.#recordCoveredResolution(result, execution);
      },
      start: (options = {}) => {
        assertActive();
        active = false;
        this.reserved = false;
        return this.#start(options, execution);
      },
      release: () => {
        if (!active) return false;
        active = false;
        this.reserved = false;
        return true;
      },
    };
  }

  // Settings calls this before re-pointing the shared Immich clients. Active
  // requests retain their old client; reservations cannot publish old-library
  // selection results after the switch.
  sourceChanged() {
    this.sourceGeneration += 1;
    this.cancel();
  }

  cancel() {
    if (!this.state.running) {
      return false;
    }
    const firstCancellation = !this.state.cancelRequested;
    this.state.cancelRequested = true;
    this.runLifecycle?.providerAbortController.abort();
    if (firstCancellation) {
      this.#log('cancel requested; stopping current photo');
    }
    return true;
  }

  // Shutdown drain: request cancellation (the run checks between photos) and
  // wait for the run promise — bounded, because Immich work does not yet
  // take the run's abort signal. Provider work is aborted immediately. A run
  // that drains in time records itself as
  // 'cancelled' through its own finally; one we give up on is recorded as
  // 'interrupted' here, or it would vanish from run history when the
  // process exits before its finally reaches the database. Per-photo
  // results are already committed either way, and a queued item stays
  // queued. Returns false when the wait gave up.
  async stop(timeoutMs = 3000) {
    this.stopped = true;
    if (!this.state.running) {
      return true;
    }
    this.cancel();
    const drained = await awaitDrain(this.runPromise, timeoutMs);
    if (!drained) {
      try {
        this.recordInterrupted();
      } catch (error) {
        this.#log(`could not record the interrupted run: ${error instanceof Error ? error.message : error}`);
      }
    }
    return drained;
  }

  // Called from the process signal handler (SIGTERM/SIGINT — a restart, or
  // docker stop). The async run loop never gets to its finally block, so
  // record the run synchronously here or it vanishes from history. Per-photo
  // results are already committed; a queued item stays queued and resumes.
  recordInterrupted() {
    const lifecycle = this.runLifecycle;
    if (!this.state.running || !lifecycle || lifecycle.terminalRecorded) {
      return false;
    }
    if (!lifecycle.interrupted) {
      lifecycle.interrupted = true;
      lifecycle.terminalStatus = 'interrupted';
      lifecycle.interruptedAt = new Date().toISOString();
      this.#log('server shutting down — run interrupted; results so far are saved and the job stays queued');
    }
    this.#recordTerminal(lifecycle, {
      status: 'interrupted',
      error: null,
      finishedAt: lifecycle.interruptedAt,
    });
    return true;
  }

  #recordTerminal(lifecycle, { status, error, finishedAt }) {
    if (lifecycle.terminalRecorded) return false;
    // Freeze the view at the first terminal write, including a shutdown
    // that gave up waiting for the batch to return.
    this.state.counters ??= terminalCounters(lifecycle.report, status);
    this.repo.timings?.finishRun(lifecycle.timingRunId, status);
    this.repo.recordJobRun({
      timingRunId: lifecycle.timingRunId,
      title: this.state.title,
      provider: this.state.provider,
      model: this.state.model,
      promptVersion: this.state.promptVersion,
      taxonomyVersion: lifecycle.configuration.runKey.taxonomyVersion,
      configurationId: lifecycle.configuration.id,
      inferenceId: lifecycle.configuration.inferenceId,
      retrySourceRunId: this.state.options.retrySourceRunId,
      inferenceHostLabel: this.state.inferenceHostLabel,
      targeted: this.state.options.targeted,
      status,
      error,
      counters: this.state.counters,
      log: this.state.log,
      startedAt: this.state.startedAt,
      finishedAt,
    });
    lifecycle.terminalRecorded = true;
    lifecycle.terminalStatus = status;
    return true;
  }

  #resolveProvider(requestedProvider) {
    const providerName = requestedProvider || this.config.defaultProvider;
    const providerOptions = this.config.providers[providerName];
    if (!providerOptions) {
      throw new Error(`Unknown provider: ${providerName}`);
    }
    return { providerName, provider: createProvider(providerName, providerOptions) };
  }

  #promptVersion() {
    const overrides = this.config.promptOverrides ?? {};
    return overrides.systemPrompt || overrides.userTemplate
      ? `${this.config.promptVersion}-custom`
      : this.config.promptVersion;
  }

  #prepare(options = {}) {
    const { providerName, provider } = this.#resolveProvider(options.provider);
    const selected = this.profiles?.resolve(options);
    const prompts = selected ?? loadPrompts(this.config.promptsDir, this.config.promptVersion);
    const overrides = this.config.promptOverrides ?? {};
    if (!selected && overrides.systemPrompt) prompts.systemPrompt = overrides.systemPrompt;
    if (!selected && overrides.userTemplate) prompts.userTemplate = overrides.userTemplate;
    const fixedOptions = {
      provider: providerName,
      limit: clampInt(options.limit, 1, 100000, 100),
      offset: clampInt(options.offset, 0, 10000000, 0),
      maxAnalyzed: options.maxAnalyzed ? clampInt(options.maxAnalyzed, 1, 100000, null) : null,
      imageSource: ['preview', 'thumbnail', 'original'].includes(options.imageSource)
        ? options.imageSource : this.config.imageSource,
      skipAnySuccessful: options.skipAnySuccessful !== false,
      retryFailureLimited: Boolean(options.retryFailureLimited),
      sendToCurate: options.sendToCurate !== false,
      reopenDecided: Boolean(options.reopenDecided),
    };
    const configuration = captureRunConfiguration({
      provider, taxonomy: selected?.taxonomy ?? this.taxonomy,
      ...(selected ? { systemPrompt: selected.systemPrompt, userTemplate: selected.userTemplate } : prompts),
      profile: selected?.attribution ?? null,
      promptVersion: selected ? `${this.config.promptVersion}-profile` : this.#promptVersion(),
      imageSource: fixedOptions.imageSource,
      inferenceHostLabel: this.config.inferenceHostLabel || null,
      processing: {
        ...fixedOptions,
        maxFailuresPerAsset: fixedOptions.retryFailureLimited ? 0 : this.config.maxFailuresPerAsset,
        listForReview: fixedOptions.sendToCurate,
        syncAiTags: true,
        captionWriteback: Boolean(this.config.captionWriteback),
        requestLimit: this.config.providers[providerName].requestLimit,
      },
    });
    return { provider, configuration, options: fixedOptions, immich: captureClient(this.immich) };
  }

  #filterFor(execution) {
    const { configuration, options } = execution;
    return (assetIds) => this.repo.assetIdsNeedingWork(assetIds, {
      runKey: configuration.runKey,
      skipAnySuccessful: options.skipAnySuccessful,
      maxFailuresPerAsset: configuration.snapshot.processing.maxFailuresPerAsset,
    });
  }

  // Batch filter for skip-aware slice resolution: given asset ids, returns
  // { needy, successful, failureLimited } — the subset a run with these
  // options would actually analyze, plus the dropped ids classified so the
  // caller can review-list the already-enriched ones and report terminal
  // failures honestly. Uses the same run key start() would resolve, so it
  // never drops a photo the run would process; the runner's own per-photo
  // checks stay as the race-safety second layer.
  needsWorkFilter(options = {}) {
    return this.#filterFor(this.#prepare(options));
  }

  // The library-wide stuck set for the Enrich page's retry affordance:
  // photos whose content failures under the active run key reached the
  // limit, with no success covering them since. Resolves the same run key
  // start() would, so the listed ids are exactly what a retry run targets.
  // skipAnySuccessful is deliberately true: a photo enriched under ANY
  // setup has data and isn't "stuck" — re-running it under the current
  // model is the compare workflow (uncheck "Only unenriched"), not this
  // affordance's job.
  failureLimitedSummary({ provider, profileId } = {}) {
    const { configuration } = this.#prepare({ provider, profileId });
    const runKey = configuration.runKey;
    const providerName = runKey.provider;
    return {
      provider: providerName,
      model: runKey.model,
      maxFailuresPerAsset: this.config.maxFailuresPerAsset,
      // Cap matches start()'s assetIds cap so one retry can take the lot.
      ...this.repo.failureLimitedAssetIds({
        runKey,
        maxFailuresPerAsset: this.config.maxFailuresPerAsset,
        skipAnySuccessful: true,
        limit: 10000,
      }),
    };
  }

  // The stuck strip's details popup renders the failureLimitedSummary set as
  // human-readable rows: filename, capture date, and the failure message that
  // put each photo here. It is capped well below the retry cap; a popup past
  // 500 rows is a scrolling exercise, and truncation keeps the count honest.
  failureLimitedDetails({ provider, profileId } = {}) {
    const { configuration } = this.#prepare({ provider, profileId });
    const runKey = configuration.runKey;
    const providerName = runKey.provider;
    const summary = this.repo.failureLimitedAssetIds({
      runKey,
      maxFailuresPerAsset: this.config.maxFailuresPerAsset,
      skipAnySuccessful: true,
      limit: 500,
    });
    return {
      provider: providerName,
      model: runKey.model,
      count: summary.count,
      truncated: summary.truncated,
      rows: this.repo.assetFailureDetails(summary.assetIds, { runKey }),
    };
  }

  // Server-side "Discard all" resolves the CURRENT stuck set under the active
  // run key and discards exactly that. The client never supplies ids, so a
  // stale popup can't discard beyond what is stuck right now, and the details
  // popup's 500-row display cap never limits the operation. It uses the same
  // 10,000 cap as retry; larger sets take a second click, and `truncated`
  // reports that limit.
  discardFailureLimited({ provider, profileId } = {}) {
    const { configuration } = this.#prepare({ provider, profileId });
    const runKey = configuration.runKey;
    const providerName = runKey.provider;
    const summary = this.repo.failureLimitedAssetIds({
      runKey,
      maxFailuresPerAsset: this.config.maxFailuresPerAsset,
      skipAnySuccessful: true,
      limit: 10000,
    });
    return {
      provider: providerName,
      model: runKey.model,
      count: summary.count,
      truncated: summary.truncated,
      ...this.repo.discardAssets(summary.assetIds),
    };
  }

  // A queue item that resolves to nothing runnable never reaches start(),
  // but its outcome still belongs in run history — especially when the
  // removal happens mid Run-all chain, after the HTTP response is gone.
  // Recorded like the zero-analysis run the pre-skip-aware code would have
  // produced: 0 analyzed, with the skip counters carrying the story.
  recordCoveredResolution(result) {
    return this.#recordCoveredResolution(result, this.#prepare({ provider: result.provider }));
  }

  #recordCoveredResolution({ title, covered = 0, failureLimited = 0, discarded = 0 }, { configuration }) {
    const { runKey } = configuration;
    this.repo.saveRunConfiguration(configuration);
    const now = new Date().toISOString();
    this.repo.recordJobRun({
      title: String(title || 'Photo slice'),
      provider: runKey.provider,
      model: runKey.model,
      promptVersion: runKey.promptVersion,
      taxonomyVersion: runKey.taxonomyVersion,
      configurationId: configuration.id,
      inferenceId: configuration.inferenceId,
      inferenceHostLabel: configuration.snapshot.labels.inferenceHostLabel,
      targeted: 0,
      status: 'finished',
      error: null,
      counters: {
        ...emptyCounters(),
        skippedSuccessful: covered,
        skippedFailureLimit: failureLimited,
        skippedDiscarded: discarded,
      },
      log: [
        `${now.slice(11, 19)} no photos to process in this selection` +
          (failureLimited > 0 ? `, ${failureLimited} at the failure limit` : '') +
          (discarded > 0 ? `, ${discarded} discarded` : '') +
          '; removed the queue item',
      ],
      startedAt: now,
      finishedAt: now,
    });
  }

  start(options = {}) {
    if (this.stopped) {
      throw new Error('The server is shutting down.');
    }
    if (this.isBusy()) {
      throw new Error('An enrichment run is already in progress.');
    }
    return this.#start(options, this.#prepare(options));
  }

  #start(options, execution) {
    if (this.stopped || this.isBusy()) throw new Error('An enrichment run cannot start while busy or shutting down.');
    options = { ...options, ...execution.options };
    const { provider, configuration } = execution;
    const { provider: providerName, promptVersion } = configuration.runKey;
    // Targeted mode ("Send to Enrich"): analyze exactly these assets instead
    // of paging the library newest-first.
    const assetIds = Array.isArray(options.assetIds)
      ? [...new Set(options.assetIds.map((id) => String(id || '').trim()).filter(Boolean))].slice(0, 10000)
      : null;
    // Deliberate retry of photos stuck at the content-failure limit: the cap
    // is off for this one run, but only ever for an explicit asset list — a
    // library-wide bypass would re-burn spend on every broken photo at once.
    // Failure history is never cleared: a retry that fails again just deepens
    // the count, and one that succeeds leaves the stuck set naturally.
    const retryFailureLimited = Boolean(options.retryFailureLimited);
    if (retryFailureLimited && !assetIds) {
      throw new Error('Retrying failure-limited photos needs an explicit asset list.');
    }

    // Fail before claiming the runner if durable timing cannot be started.
    const timingRunId = this.repo.timings?.startRun(configuration) ?? null;
    const { requestLimit } = configuration.snapshot.processing;
    this.reached = requestLimit > 1 ? { position: 0, total: 0, open: 0 } : null;
    this.state = {
      ...idleState(),
      // Only for a run that may send several requests at once.
      ...(requestLimit > 1 ? { aiRequests: { limit: requestLimit } } : {}),
      timingRunId,
      running: true,
      startedAt: new Date().toISOString(),
      provider: providerName,
      model: provider.modelName,
      inferenceHostLabel: configuration.snapshot.labels.inferenceHostLabel,
      profile: configuration.snapshot.profile ?? null,
      configurationId: configuration.id,
      inferenceId: configuration.inferenceId,
      promptVersion,
      title: String(
        options.title || (assetIds ? (retryFailureLimited ? 'Retry failed photos' : 'Targeted run') : 'Library sweep'),
      ),
      options: {
        retryFailureLimited,
        retrySourceRunId: Number.isSafeInteger(Number(options.retrySourceRunId)) && Number(options.retrySourceRunId) > 0
          ? Number(options.retrySourceRunId)
          : null,
        limit: clampInt(options.limit, 1, 100000, 100),
        offset: clampInt(options.offset, 0, 10000000, 0),
        skipAnySuccessful: options.skipAnySuccessful !== false,
        maxAnalyzed: options.maxAnalyzed ? clampInt(options.maxAnalyzed, 1, 100000, null) : null,
        imageSource: ['preview', 'thumbnail', 'original'].includes(options.imageSource)
          ? options.imageSource
          : this.config.imageSource,
        targeted: assetIds ? assetIds.length : null,
        // Set for queue runs so the UI can lock that item's Remove button.
        queueItemId: Number.isFinite(Number(options.queueItemId)) ? Number(options.queueItemId) : null,
        sendToCurate: options.sendToCurate !== false,
        reopenDecided: Boolean(options.reopenDecided),
      },
    };
    // Runs once after a clean finish (not failed, not cancelled) — used by
    // the queue's "re-open in Curate" option to clear earlier decisions.
    this.onRunFinished = typeof options.onFinished === 'function' ? options.onFinished : null;
    if (assetIds) {
      this.#log(`targeted run: ${assetIds.length} assets from a slice${options.sliceTruncated ? ' (capped — send again for the rest)' : ''}`);
    }
    if (retryFailureLimited) {
      const source = this.state.options.retrySourceRunId;
      this.#log(source
        ? `retrying failures from run #${source}: the content-failure cap is off for this run; failures still count toward each photo's history`
        : `retrying photos at the failure limit: the ${this.config.maxFailuresPerAsset}-failure cap is off for this run; failures still count toward each photo's history`);
    }
    if (options.reopenDecided) {
      this.#log('when this run finishes, earlier Curate decisions for these photos will be cleared for re-review');
    }

    // Per-run latch: an interruption record written after a timed-out drain
    // remains the sole terminal history row even if abandoned async work
    // later settles. Kept separate from UI state so queue completion cannot
    // accidentally reset it while the old promise unwinds.
    const lifecycle = {
      timingRunId,
      configuration,
      interrupted: false,
      interruptedAt: null,
      terminalRecorded: false,
      terminalStatus: null,
      report: { counters: emptyCounters(), refused: 0, interrupted: 0, pending: 0, selectionSize: null },
      providerAbortController: new AbortController(),
    };
    this.runLifecycle = lifecycle;
    // Stored so stop() can drain the in-flight run; #run never rejects.
    this.runPromise = this.#run(execution, assetIds, lifecycle);
    return this.status();
  }

  async #run(execution, assetIds, lifecycle) {
    const { provider, configuration } = execution;
    this.activeProvider = provider;
    let listed = 0;
    let aiSession;
    try {
      aiSession = this.aiScheduler?.session(provider, 'enrich', {
        signal: lifecycle.providerAbortController.signal,
        eligible: () => !this.stopped && !this.state.cancelRequested,
      });
      this.aiSession = aiSession;
      const { listedForReview } = await runBatch({
        report: lifecycle.report,
        immich: execution.immich,
        repo: this.repo,
        provider,
        aiSession,
        aiConnections: this.aiConnections,
        configuration,
        timingRunId: lifecycle.timingRunId,
        taxonomy: configuration.taxonomy,
        systemPrompt: configuration.systemPrompt,
        userTemplate: configuration.userTemplate,
        assetIds,
        limit: this.state.options.limit,
        offset: this.state.options.offset,
        skipAnySuccessful: this.state.options.skipAnySuccessful,
        maxAnalyzed: this.state.options.maxAnalyzed,
        maxFailuresPerAsset: configuration.snapshot.processing.maxFailuresPerAsset,
        retryFailureLimited: this.state.options.retryFailureLimited,
        imageSource: this.state.options.imageSource,
        promptVersion: this.state.promptVersion,
        syncAiTags: configuration.snapshot.processing.syncAiTags === true,
        onTagsQueued: this.onTagsQueued,
        applyTags: false,
        dryRun: true,
        listForReview: this.state.options.sendToCurate,
        // Read at run start; the background worker also checks the live
        // setting, so a mid-run toggle just pauses the queue, not the run.
        captionWriteback: configuration.snapshot.processing.captionWriteback,
        requestLimit: configuration.snapshot.processing.requestLimit ?? 1,
        onRequestGate: (gate) => { this.requestGate = gate; },
        shouldStop: () => this.state.cancelRequested,
        signal: lifecycle.providerAbortController.signal,
        log: (message) => this.#onProgress(message),
      });
      listed = listedForReview ?? 0;
      this.state.finishedAt = new Date().toISOString();
      this.state.cancelled = this.state.cancelRequested;
      this.#log(this.state.cancelled ? 'run cancelled' : 'run complete');
    } catch (error) {
      this.state.error = this.#diagnostic(error);
      this.state.finishedAt = new Date().toISOString();
      this.#log(`run failed: ${this.state.error}`);
    } finally {
      aiSession?.close();
      if (this.aiSession === aiSession) this.aiSession = null;
      this.requestGate = null;
      this.state.running = false;
      this.state.cancelRequested = false;
      try {
        this.#recordTerminal(lifecycle, {
          status: lifecycle.interrupted
            ? 'interrupted'
            : this.state.error
              ? 'failed'
              : this.state.cancelled
                ? 'cancelled'
                : 'finished',
          error: lifecycle.interrupted ? null : this.state.error,
          finishedAt: lifecycle.interrupted ? lifecycle.interruptedAt : this.state.finishedAt,
        });
      } catch (error) {
        this.#log(`could not record run history: ${error instanceof Error ? error.message : error}`);
      }
      // Once interruption has been published, the abandoned promise may
      // only settle and clear in-memory state. It must never remove/advance
      // its queue item or invoke a clean-finish callback after shutdown gave
      // up waiting for it.
      if (lifecycle.interrupted) {
        this.onRunFinished = null;
        return;
      }
      // "Send results to Curate": photos join the review list as they are
      // enriched during the run (or explicitly targeted with existing results) — never on
      // failure, so Curate holds no un-enriched mystery rows. Failed photos
      // stay with the queue item and re-enter when a later run enriches
      // them. Decided photos stay decided — membership never resets
      // decisions.
      if (this.state.options.sendToCurate && !this.state.error && this.state.counters) {
        const failed = this.state.counters.stopped?.failed ?? this.state.counters.failed ?? 0;
        // Honest about the failure limit: a normal run's failures re-enter
        // only until they hit the cap. A deliberate retry can also include
        // first-time or infrastructure failures from a history card, so
        // describe their retry path without claiming they are all capped.
        const failedNote = failed === 0
          ? ''
          : this.state.options.retryFailureLimited
            ? `; ${failed} failed photo(s) stay out — re-run them again from Recent runs if needed`
            : `; ${failed} failed photo(s) stay out and retry on the next run (until they hit the failure limit)`;
        this.#log(`sent to Curate: ${listed} photo(s) newly listed for review${failedNote}`);
      }
      const onFinished = this.onRunFinished;
      this.onRunFinished = null;
      if (onFinished && !this.state.error && !this.state.cancelled) {
        try {
          onFinished();
          if (this.state.options.reopenDecided) {
            this.#log('cleared earlier Curate decisions — these photos are back in the review queue');
          }
        } catch (error) {
          this.#log(`post-run bookkeeping failed: ${error instanceof Error ? error.message : error}`);
        }
      } else if (onFinished) {
        this.#log('run did not finish cleanly — the job stays queued; run it again to continue where it left off');
      }
    }
  }

  #onProgress(message) {
    const match = /^\[(\d+)\/(\d+)\]( analyzing)?/.exec(message);
    if (match) {
      this.state.progress = { position: Number(match[1]), total: Number(match[2]) };
    }
    const counterMatch = /^ {2}(tags|failed)/.exec(message);
    if (counterMatch) {
      const key = counterMatch[1] === 'tags' ? 'succeeded' : 'failed';
      this.state.liveCounters[key] += 1;
    }
    // Above 1 the photos that are still open do not count as reached yet.
    const { reached } = this;
    if (reached && (match || counterMatch)) {
      if (match) { reached.position = Math.max(reached.position, Number(match[1])); reached.total = Number(match[2]); }
      reached.open += (match?.[3] ? 1 : 0) - (counterMatch ? 1 : 0);
      this.state.progress = { position: Math.max(0, reached.position - reached.open), total: reached.total };
    }
    this.#log(message);
  }

  #log(message) {
    this.state.log.push(`${new Date().toISOString().slice(11, 19)} ${this.#diagnostic(message)}`);
    if (this.state.log.length > LOG_TAIL_LIMIT) {
      // Keep one visible marker plus the newest entries. The database sink
      // independently reapplies its own byte and entry ceilings.
      this.state.log.splice(0, this.state.log.length - LOG_TAIL_LIMIT + 1);
      this.state.log.unshift('… earlier log entries omitted');
    }
  }

  #diagnostic(value) {
    return sanitizeDiagnostic(value instanceof Error ? value.message : value, {
      secrets: configuredSecrets(this.config, this.immich),
    });
  }
}

function availableProviders(config) {
  const requirements = {
    cloud_openai: (options) => Boolean(options.apiKey),
    local_lmstudio: (options) => Boolean(options.modelName),
    openai_compatible: (options) => Boolean(options.baseUrl && options.modelName),
    openrouter: (options) => Boolean(options.apiKey),
    cloud_ollama: (options) => Boolean(options.apiKey),
    local_ollama: (options) => Boolean(options.modelName),
    // No default model ships for Venice, so both halves are required.
    venice: (options) => Boolean(options.apiKey && options.modelName),
    cloud_anthropic: (options) => Boolean(options.apiKey && options.modelName?.trim()),
  };
  return Object.entries(config.providers).map(([name, options]) => ({
    name,
    configured: requirements[name]?.(options) ?? false,
    model: options.modelName || null,
  }));
}

function idleState() {
  return {
    running: false,
    cancelRequested: false,
    cancelled: false,
    title: null,
    promptVersion: null,
    startedAt: null,
    finishedAt: null,
    provider: null,
    model: null,
    inferenceHostLabel: null,
    options: null,
    progress: null,
    liveCounters: { succeeded: 0, failed: 0 },
    counters: null,
    error: null,
    log: [],
  };
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(parsed)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, parsed));
}
