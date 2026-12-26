import { ImmichApiError } from '../immich.mjs';

// Shared by the caption and AI-tag queues: when may "Immich does not have
// this photo" close a queued item?
//
// Immich reports a deleted photo as 400 "Not found or no asset.read access"
// (2.7, 3.4 and 4.0), and says the same about a photo the API key may not
// read. A 404 usually comes from something else: Immich in maintenance mode,
// where the photo routes do not exist, or a reverse proxy in front of an
// Immich that is down. Neither answer alone proves that the photo is gone.

// Stored with a closed item. It claims only what the answer shows: the photo
// may be deleted, locked, or owned by another account.
export const PHOTO_NOT_SHOWN = 'Immich no longer shows this photo to Pictaria.';

const ROUTE_MISSING = /\bCannot GET\b/i;

// Immich's answers say nothing certain about the photo right now. The item
// has to wait, without spending one of its attempts.
export class UnclearPhotoAnswerError extends Error {
  constructor(message) {
    super(`${message} The photo stays queued.`);
    this.name = 'UnclearPhotoAnswerError';
  }
}

// Returns { asset }, or { missing: true } once Immich has listed photos
// normally and then still not shown this one. The second read matters when
// Immich comes back between the first answer and the check: only an answer
// given after the check says anything about the photo.
export async function readPhoto(immich, assetId) {
  const first = await readOnce(immich, assetId);
  if (!first.missing) return first;
  try {
    await assertListsPhotos(immich);
    const second = await readOnce(immich, assetId);
    if (second.missing && !saysPhotoNotFound(second.answer)) throw new Error(second.answer);
    return second;
  } catch (error) {
    if (error instanceof UnclearPhotoAnswerError) throw error;
    throw new UnclearPhotoAnswerError('Immich reported a photo as missing, but is not answering normally right now'
      + ` (${error instanceof Error ? error.message : String(error)}).`);
  }
}

async function readOnce(immich, assetId) {
  let asset;
  try {
    asset = await immich.getAsset(assetId);
  } catch (error) {
    if (isMissingPhotoAnswer(error)) return { missing: true, answer: error.message };
    throw error;
  }
  // Every photo has a type. The client turns an empty answer into a bare
  // { id }, and a caption written on the strength of that could replace
  // someone's own description.
  if (asset?.id !== assetId || typeof asset.type !== 'string') {
    throw new UnclearPhotoAnswerError('Immich answered without the details of a photo.');
  }
  return { asset };
}

function isMissingPhotoAnswer(error) {
  return error instanceof ImmichApiError && (error.status === 404
    || (error.status === 400 && /^Not found or no asset\.read access\b/i.test(error.message)));
}

// For a longer operation that reads this photo along the way: did it stop
// because that read reported the photo as missing? The request decides, not
// the message: behind a proxy, a refused write can say "Cannot GET", too.
export function reportsPhotoMissing(error, assetId) {
  return isMissingPhotoAnswer(error) && error.request === `GET /assets/${encodeURIComponent(assetId)}`;
}

// One small request that needs Immich's API, its database, the API key and
// the same asset.read permission as the photo itself. /server/ping would not
// do: it also answers in maintenance mode.
async function assertListsPhotos(immich) {
  const page = await immich.searchMetadata({ page: 1, size: 1 });
  const photos = page?.assets?.items;
  if (!Array.isArray(photos)) throw new Error('its photo search gave an unexpected answer');
  if (!photos.some((photo) => typeof photo?.id === 'string' && photo.id)) throw new Error('its photo search lists no photos');
}

// "Cannot GET /api/assets/…" says that the route is missing, not the photo.
// An error page of a proxy says neither; the client reports only its status.
function saysPhotoNotFound(answer) {
  return /\bnot found\b/i.test(answer) && !ROUTE_MISSING.test(answer);
}
