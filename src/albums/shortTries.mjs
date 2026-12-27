import { ImmichApiError } from '../immich.mjs';
import { albumRead } from './metadataSearch.mjs';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
// After an update that Immich could not answer: 15 minutes, 1, 4 and 12 hours.
// Together they stay inside the shortest interval a rule can have, one day.
const SHORT_TRY_WAITS_MS = [15, 60, 240, 720].map((minutes) => minutes * MINUTE_MS);

// Which short try a rule is waiting for, or -1. The saved times are the only
// record: the next run is exactly one of the waits after the last one. The
// normal interval is whole days, so its gap never equals a wait.
function pendingShortTry(job) {
  if (!job.lastError) return -1;
  return SHORT_TRY_WAITS_MS.indexOf(Date.parse(job.nextRunAt) - Date.parse(job.lastRunAt));
}

export function waitsForShortTry(job) {
  return pendingShortTry(job) !== -1;
}

// When a failed update runs again, and the reason to save with it.
// `outage` is the plain reason from describeOutage, or null. A manual Run
// starts the short tries again from the first one.
export function planAfterFailure({ job, startedAt, scheduled, outage, error }) {
  const reason = error instanceof Error ? error.message : String(error);
  if (!job.smart || !job.enabled || !job.intervalDays) {
    return { nextRunAt: null, lastError: reason };
  }
  const started = startedAt.getTime();
  const pending = scheduled ? pendingShortTry(job) : -1;
  const waited = SHORT_TRY_WAITS_MS.slice(0, pending + 1).reduce((sum, wait) => sum + wait, 0);
  // The normal interval counts from the first failed update, not the last try.
  // This try can have started late, so count back from when it was due. If
  // Pictaria was off past that whole interval, count back from now.
  const interval = job.intervalDays * DAY_MS;
  const due = pending === -1 ? started : Math.min(started, Date.parse(job.nextRunAt));
  const planned = due - waited + interval;
  const normal = planned > started ? planned : started - waited + interval;
  const short = started + SHORT_TRY_WAITS_MS[pending + 1];
  // Past the last wait `short` is NaN, and a comparison with it is false.
  return outage && short < normal
    ? { nextRunAt: new Date(short).toISOString(), lastError: outage }
    : { nextRunAt: new Date(normal).toISOString(), lastError: reason };
}

// A plain sentence when Immich gave no usable answer because it is down,
// starting, overloaded or in maintenance mode. Null for every other failure:
// a rejected key, a refused request or an unreadable answer stays the same
// however often it is tried.
export async function describeOutage(error, immich, config) {
  if (!(error instanceof ImmichApiError)) return null;
  const { status } = error;
  if (status === null) {
    const timeout = /timed out after (\d+)ms$/.exec(error.message);
    if (!timeout) return 'The connection to Immich failed.';
    const seconds = Math.max(1, Math.round(timeout[1] / 1000));
    return `Immich did not answer within ${seconds} second${seconds === 1 ? '' : 's'}.`;
  }
  if (status === 404) {
    // In maintenance mode Immich has no search routes, so they answer 404.
    return await inMaintenance(immich, config)
      ? 'Immich is in maintenance mode.'
      : 'Immich does not answer searches right now.';
  }
  if (status === 408) return 'Immich did not receive the request in time.';
  if (status === 429) return 'Immich is receiving too many requests right now.';
  // A proxy in front of Immich sends these three while Immich is down.
  if (status >= 502 && status <= 504) return 'Immich is not available right now.';
  if (status >= 500) return 'Immich had an internal error.';
  return null;
}

// One more read of the same update, so it counts toward the update's limits.
async function inMaintenance(immich, config) {
  try {
    const answer = await albumRead(config, () => immich.requestJson('/server/config'));
    return answer?.maintenanceMode === true;
  } catch {
    return false;
  }
}
