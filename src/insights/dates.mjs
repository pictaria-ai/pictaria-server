const ISO_CAPTURE_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))?$/;
const DAY_MS = 86_400_000;

// Immich returns three capture times for an asset (metadata.service.ts at
// v2.7.5 and v3.1.0):
//
// - `localDateTime` is the wall-clock time where the photo was taken,
//   written as if it were UTC. A photo taken at 19:30 on 2026-12-31 in
//   California is "2026-12-31T19:30:00.000Z".
// - `exifInfo.dateTimeOriginal` and `fileCreatedAt` are the real instant:
//   "2027-01-01T03:30:00.000Z" for that photo.
//
// A photo whose file has no time zone gets the same value in all of them.
// Insights and the voice answers count a photo's day, month and year in the
// local time where it was taken, so `localDateTime` comes first and the
// instants are the fallback. The day is the first ten characters of the
// chosen value: never convert it through a time zone, which would shift it
// a second time.
export const CAPTURE_TIME_SOURCES = Object.freeze([
  Object.freeze({ field: 'localDateTime', read: (asset) => asset?.localDateTime }),
  Object.freeze({ field: 'dateTimeOriginal', read: (asset) => asset?.exifInfo?.dateTimeOriginal }),
  Object.freeze({ field: 'fileCreatedAt', read: (asset) => asset?.fileCreatedAt }),
]);

// Immich's search filters `takenAfter`/`takenBefore` compare against
// `fileCreatedAt`, the instant. A local calendar day spans the instants from
// 14 hours before its UTC midnight (UTC+14) to 12 hours after its UTC end
// (UTC-12); a 14-hour margin on both sides covers every offset.
export const MAX_CAPTURE_OFFSET_MS = 14 * 3600_000;

export function isValidCalendarDay(value) {
  if (typeof value !== 'string') return false;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return false;
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= daysInMonth[month - 1];
}

export function isValidCaptureTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = value.match(ISO_CAPTURE_TIMESTAMP);
  if (!match || !isValidCalendarDay(`${match[1]}-${match[2]}-${match[3]}`)) return false;
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return false;
  if (match[7]) {
    const offsetHour = Number(match[8]);
    const offsetMinute = Number(match[9]);
    if (offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return false;
  }
  return Number.isFinite(Date.parse(value));
}

// An ISO timestamp as nanoseconds since the epoch, keeping any precision
// finer than the millisecond a Date (and so an Immich query bound) can name.
// Null when the value is not an ISO timestamp.
export function instantNanos(value) {
  const match = typeof value === 'string'
    && value.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d{1,9}))?(?:Z|[+-]\d{2}:\d{2})$/);
  const ms = match ? Date.parse(value) : NaN;
  if (!Number.isSafeInteger(ms)) return null;
  return BigInt(ms) * 1_000_000n + BigInt((match[1] || '').padEnd(9, '0').slice(3));
}

// The first capture time `accept` takes, in CAPTURE_TIME_SOURCES order, or
// null. A missing source is skipped; so is one `accept` rejects.
export function pickCaptureTime(asset, accept = isValidCaptureTimestamp) {
  for (const { read } of CAPTURE_TIME_SOURCES) {
    const value = read(asset);
    if (value === null || value === undefined) continue;
    if (accept(value)) return value;
  }
  return null;
}

// Instant bounds for Immich's takenAfter/takenBefore that contain every
// photo whose local day falls in [fromDay, toDay]. Either day may be null
// (open-ended). `core` is the part of that span in which every offset gives
// a local day inside the range, or null when the range is too short to have
// one; photos outside the core must be checked one by one.
export function localDayInstantWindow(fromDay, toDay) {
  const start = fromDay ? Date.parse(`${fromDay}T00:00:00.000Z`) : null;
  const end = toDay ? Date.parse(`${toDay}T00:00:00.000Z`) + DAY_MS - 1 : null;
  const wide = {
    takenAfter: start === null ? null : new Date(start - MAX_CAPTURE_OFFSET_MS).toISOString(),
    takenBefore: end === null ? null : new Date(end + MAX_CAPTURE_OFFSET_MS).toISOString(),
  };
  const coreStart = start === null ? null : start + MAX_CAPTURE_OFFSET_MS;
  const coreEnd = end === null ? null : end - MAX_CAPTURE_OFFSET_MS;
  const core = coreStart !== null && coreEnd !== null && coreStart > coreEnd
    ? null
    : {
      takenAfter: coreStart === null ? null : new Date(coreStart).toISOString(),
      takenBefore: coreEnd === null ? null : new Date(coreEnd).toISOString(),
    };
  return { wide, core };
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
