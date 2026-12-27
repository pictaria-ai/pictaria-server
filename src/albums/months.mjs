import { MAX_CAPTURE_OFFSET_MS, pickCaptureTime } from '../insights/dates.mjs';
import { UpstreamPaginationError } from '../pagination.mjs';

// Months of a rule, in any year: "every December" is [12]. A rule for the
// whole year has no list at all, so older rules keep their file and signature.

const NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export const INVALID_MONTHS = 'Choose months from 1 to 12, or leave months out for the whole year.';
export const MONTHS_WITH_SEARCH = 'Months work only without a text search. Clear Immich Text Search to choose months.';

// Each month once, ascending, so that the order of the clicks changes nothing.
// All twelve are the whole year: an empty list. Null when it is no valid list,
// and an empty one is not: it must never quietly turn into the whole year.
export function parseMonths(value) {
  if (!Array.isArray(value) || value.length === 0
    || !value.every((month) => Number.isInteger(month) && month >= 1 && month <= 12)) return null;
  const months = [...new Set(value)].sort((a, b) => a - b);
  return months.length === 12 ? [] : months;
}

// Asked before the filters are normalized, which drops a list of all twelve.
export function monthsWithSearch(query, filters) {
  return Boolean(String(query || '').trim()) && filters?.months !== undefined;
}

// For a saved rule, whose file can be damaged or edited by hand: a list that is
// none, or months next to a text search or Best of, which Pictaria never saves.
export function hasUnreadableMonths(rule) {
  const months = rule?.filters?.months;
  return months !== undefined
    && (parseMonths(months) === null || Boolean(rule.bestOf) || monthsWithSearch(rule.query, rule.filters));
}

export function describeMonths(months) {
  return months.map((month) => NAMES[month - 1]).join(', ');
}

// The local date where the photo was taken, as Immich and Insights show it.
// Immich always sends one. Without it nobody knows whether the photo belongs in
// the album, so the update stops instead of taking the photo out.
export function takenInMonths(asset, months) {
  const time = pickCaptureTime(asset);
  if (time === null) {
    throw new UpstreamPaginationError('Immich returned missing or unsupported capture timestamps. Album membership was left unchanged.');
  }
  return months.includes(Number(time.slice(5, 7)));
}

// Follows the pages of one search. For each it answers the instant from which
// to search next, or null to read on with the next page.
//
// Skipping relies on Immich's order, newest first. So nothing is skipped until
// the pages have shown it, nor after one photo out of order. If that photo comes
// after a skip, photos can be missing already and the update stops.
export function followPages(months) {
  let last = Infinity;
  let descending = false;
  let ordered = true;
  let skipped = false;
  return (items) => {
    for (const { fileCreatedAt } of items) {
      const taken = Date.parse(fileCreatedAt);
      if (!(taken <= last)) ordered = false;
      if (taken < last && last !== Infinity) descending = true;
      last = taken;
    }
    if (!ordered && skipped) {
      throw new UpstreamPaginationError('Immich returned inconsistent capture-date ordering or bounds. Album membership was left unchanged.');
    }
    const next = ordered && descending ? skipToEarlierMonth(last, months) : null;
    if (next !== null) {
      last = next;
      skipped = true;
    }
    return next;
  };
}

// The end of the next earlier chosen month, or null in or close to a chosen one.
// Immich searches by instant but the month is a local date, so a chosen month
// covers up to 14 hours more on both sides.
export function skipToEarlierMonth(last, months) {
  const date = new Date(last);
  // From the next month, which the margin can reach, back over a whole year.
  for (let offset = 1; offset >= -12; offset -= 1) {
    const first = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
    if (!months.includes(first.getUTCMonth() + 1)) continue;
    const start = first.getTime() - MAX_CAPTURE_OFFSET_MS;
    const end = Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 1) - 1 + MAX_CAPTURE_OFFSET_MS;
    if (end < last) return end;
    if (start <= last) return null;
  }
  return null;
}
