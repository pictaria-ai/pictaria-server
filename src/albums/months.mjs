import { MAX_CAPTURE_OFFSET_MS, pickCaptureTime } from '../insights/dates.mjs';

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

// For a saved rule, whose file can be damaged or edited by hand.
export function hasUnreadableMonths(filters) {
  return filters?.months !== undefined && parseMonths(filters.months) === null;
}

export function describeMonths(months) {
  return months.map((month) => NAMES[month - 1]).join(', ');
}

// The local date where the photo was taken, as Immich and Insights show it.
export function takenInMonths(asset, months) {
  const time = pickCaptureTime(asset);
  return time !== null && months.includes(Number(time.slice(5, 7)));
}

// Where reading can continue after this page (newest first): the end of the
// next earlier chosen month, as an instant. Null to read on with the next page.
//
// Immich searches by instant but the month is a local date, so a chosen month
// covers up to 14 hours more on both sides. Null inside that range. Null too
// when the page is not in the expected order: skipping relies on it.
export function skipToEarlierMonth(items, months) {
  let last = Infinity;
  for (const { fileCreatedAt } of items) {
    const taken = Date.parse(fileCreatedAt);
    if (!(taken <= last)) return null;
    last = taken;
  }
  if (!Number.isFinite(last)) return null;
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
