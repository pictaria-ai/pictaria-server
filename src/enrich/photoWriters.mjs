import { parseImmichVersion } from '../immichCompatibility.mjs';
import { ImmichApiError } from '../immich.mjs';
import { captureClient } from './runConfiguration.mjs';

export function ownerId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value) ? value : '';
}

// A connection change replaces the whole record, even if settings later
// change back. Nothing obtained from the identity endpoints is persisted.
export class PhotoWriters {
  #state;
  constructor(repo, client) {
    this.repo = repo;
    this.client = client;
    this.reset();
  }

  reset() {
    this.#state = { baseUrl: this.client.baseUrl, apiKey: this.client.apiKey,
      user: '', enabled: false, legacy: false, retryAt: 0, checking: null,
      needsPermission: false, samples: null, rotate: false, retryOnIdle: false };
  }

  get state() {
    if (!sameConnection(this.client, this.#state)) this.reset();
    return this.#state;
  }

  get mainUser() { return this.state.user; }
  get needsPermission() { return this.state.needsPermission; }

  get idleRetryDue() {
    const state = this.state;
    return state.retryOnIdle && !state.checking && Date.now() >= state.retryAt;
  }

  // Health already reads permissions for open pages. A new grant can
  // retire the prompt, but only a fresh identity check can select a user.
  observePermissions(permissions) {
    const state = this.state;
    if (state.needsPermission && (permissions.includes('all') || permissions.includes('user.read'))) {
      state.needsPermission = false;
      state.retryOnIdle = true;
    }
  }

  observeOwner(owner) {
    const state = this.#state;
    if (state.samples && !Object.hasOwn(state.samples, owner)) state.rotate = true;
  }

  async identify(client) {
    const state = this.state;
    if (!sameConnection(client, state)) return null;
    if (!state.user && !state.checking && Date.now() >= state.retryAt) {
      state.checking = this.#learn(client, state).finally(() => {
        state.checking = null;
        state.retryAt = Date.now() + 60_000;
      });
    }
    if (state.checking) await state.checking;
    return this.state === state ? state : null;
  }

  async #learn(client, state) {
    // Never propagate an identity response or diagnostic (it can contain
    // names and email addresses). Bound the whole probe, including partners.
    const signal = AbortSignal.timeout(5000);
    const ask = (path, options) => client.requestJson(path, { ...options, signal });
    let user = '';
    state.needsPermission = false;
    state.retryOnIdle = false;
    try {
      const version = parseImmichVersion(await ask('/server/version'));
      if (!version) return;
      state.legacy = version.major < 4;
      if (state.legacy) return;
      state.enabled = true;
      const { permissions } = await ask('/api-keys/me');
      if (!Array.isArray(permissions) || !permissions.every(p => typeof p === 'string')) return;
      if (permissions.includes('all') || permissions.includes('user.read')) {
        user = ownerId((await ask('/users/me'))?.id);
      } else {
        // One filtered read can identify even an account with no photos.
        if (permissions.includes('album.read')) {
          user = albumOwner(await ask('/albums?isOwned=true'));
        }
        if (!user && permissions.includes('tag.read') && permissions.includes('asset.read')) {
          // Reuse only candidate IDs, never an access result. An account
          // owning no photos need not rescan the database every minute.
          if (!state.samples || state.rotate) {
            const samples = this.repo.ownerSamples(state.samples);
            // The first write after an upgrade may supply the first owner.
            state.retryOnIdle = !state.samples && !samples.length;
            state.samples = Object.fromEntries(samples.map(({ id, owner }) => [owner, id]));
            state.rotate = false;
          }
          for (const [owner, id] of Object.entries(state.samples)) {
            if (signal.aborted || this.state !== state) return;
            let available = false;
            try {
              if (!ownerId(id) || !ownerId(owner)) continue;
              const asset = await client.getAsset(id, { signal });
              if (asset?.id !== id || asset.type !== 'IMAGE' || asset.ownerId !== owner ||
                  asset.isTrashed !== false || asset.isOffline !== false || asset.visibility === 'locked') continue;
              available = true;
              const tags = await ask('/tags/assets/search', { method: 'POST', body: { assetIds: [id] } });
              if (Array.isArray(tags) && tags.every(t => ownerId(t?.tagId) &&
                  Array.isArray(t.assetIds) && t.assetIds.length === 1 && t.assetIds[0] === id)) {
                user = owner;
                break;
              }
            } catch (error) {
              // A refusal for one photo says nothing about the next owner.
              if (!(error instanceof ImmichApiError && [400, 403, 404].includes(error.status))) return;
            } finally {
              if (!available) state.rotate = true;
            }
          }
        }
        // Only a successful permission lookup and completed fallbacks can
        // justify asking for a grant. A timeout says nothing about access.
        state.needsPermission = !user && !signal.aborted && !state.retryOnIdle;
      }
    } catch { return; }
    if (user && !signal.aborted && this.state === state) {
      state.samples = null;
      state.user = user;
      this.repo.recoverWaiting();
    }
  }
}

function albumOwner(albums) {
  if (!Array.isArray(albums) || !albums.length) return '';
  let user = '';
  for (const album of albums) {
    if (!Array.isArray(album?.albumUsers)) return '';
    const owners = album.albumUsers.filter(entry => entry?.role === 'owner');
    const id = ownerId(owners[0]?.user?.id);
    if (owners.length !== 1 || !id || (user && id !== user)) return '';
    user = id;
  }
  return user;
}

const sameConnection = (a, b) => a.baseUrl === b.baseUrl && a.apiKey === b.apiKey;

// Capture before the first await. Every mutation, including a later repair,
// uses this operation's connection. An unknown identity keeps legacy behavior.
export function capturePhotoClient(client) {
  return client && ('baseUrl' in client || 'apiKey' in client) ? captureClient(client) : client;
}

export async function beginPhotoWrite(repo, shared, client = capturePhotoClient(shared)) {
  const writers = repo?.writers;
  const state = writers ? await writers.identify(client) : {};
  const current = () => sameConnection(client, shared) && (!writers || state === writers.state);
  const user = state?.user;
  return {
    client, user, enabled: Boolean(state?.enabled), legacy: Boolean(state?.legacy), current,
    forOwner(owner) { return owner && user && owner !== user ? null : client; },
  };
}

export async function refusedOtherOwner(error, write, id) {
  if (!write.enabled || write.user || !(error instanceof ImmichApiError) || error.status !== 400 ||
      !/^Not found or no asset\.update access(?:;|$)/i.test(error.message)) return false;
  try {
    const asset = await write.client.getAsset(id);
    return asset?.id === id && asset.type === 'IMAGE' && asset.isTrashed === false &&
      asset.isOffline === false && asset.visibility !== 'locked';
  } catch { return false; }
}
