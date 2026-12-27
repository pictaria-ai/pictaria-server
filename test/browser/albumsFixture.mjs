import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, normalize } from 'node:path';

import { SmartAlbumStore } from '../../src/albums/store.mjs';
import { createAlbumsRoutes } from '../../src/routes/albums.mjs';
import { ROOT } from './harness.mjs';

// The home page and the Albums page with the real rule store and album routes.
// Immich and the other API answers are made up.

const PUBLIC = join(ROOT, 'public');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png' };
const DAY = 86_400_000;
export const daysFromNow = (days) => new Date(Date.now() + days * DAY).toISOString();
export const names = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}`);

const OTHER_ANSWERS = {
  '/api/health': { ok: true, authRequired: true, immichConfigured: true, serverVersion: '1.3.0', immich: 'connected', immichVersion: '4.0.1' },
  '/api/session': { authenticated: true },
  '/api/support/status': {},
  '/api/enrich/status': { enabled: true, library: { enrichedTotal: 1, curatedTotal: 1 } },
  '/api/insights': {},
  '/api/frame/status': {},
  '/api/frame/stats': { ledgerAvailable: false },
  '/api/enrich/embeddings': { enabled: false },
};

export async function startFixture(track, rules) {
  const dir = mkdtempSync(join(tmpdir(), 'pictaria-not-updating-'));
  track(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SmartAlbumStore(join(dir, 'albums.json'), { installationSecret: Buffer.alloc(32, 7) });
  for (const rule of rules) {
    await store.addJob({
      albumId: `album-${rule.id}`, query: '', filters: { cities: ['Port Alder'], excludeTags: [] },
      smart: true, enabled: true, intervalDays: 7, includeAllResults: true,
      lastRunAt: daysFromNow(-1), lastSuccessAt: daysFromNow(-1), nextRunAt: daysFromNow(6),
      lastResult: { rankedCount: 12, addedCount: 1, removedCount: 0 },
      ...rule,
    });
  }
  const immich = {
    failure: null,
    members: ['photo'],
    matches: ['photo'],
    refuses: () => false,
    page: (ids) => ({ assets: { items: ids.map((id) => ({
      id, type: 'IMAGE', createdAt: daysFromNow(-60), fileCreatedAt: '2025-12-20T12:00:00.000Z', localDateTime: '2025-12-20T12:00:00.000Z',
    })), nextPage: null } }),
    async getServerVersion() { if (this.failure) throw this.failure; return { major: 4, minor: 0, patch: 1 }; },
    async searchMetadata(body) { return this.page(body.albumIds ? this.members : this.matches); },
    async searchSmart() { if (this.failure) throw this.failure; return this.page(this.matches); },
    async listTags() { return []; },
    async createAlbum() { return { id: 'new-album' }; },
    async addAssetsToAlbum(albumId, ids) {
      return ids.map((id) => (this.refuses(id) ? { id, success: false, error: 'no_permission' } : { id, success: true }));
    },
    async removeAssetsFromAlbum(albumId, ids) { return ids.map((id) => ({ id, success: true })); },
  };
  const albums = createAlbumsRoutes({
    immich, store, config: { albums: { searchPageSize: 1000, maxSearchPages: 25 } }, requireImmich: () => true,
  });
  const json = (response, status, body) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture');
    if (url.pathname in OTHER_ANSWERS) return json(response, 200, OTHER_ANSWERS[url.pathname]);
    try {
      if (await albums(request, response, url)) return undefined;
    } catch (error) {
      return json(response, error.status ?? 502, { error: { message: error.message } });
    }
    const file = normalize(join(PUBLIC, url.pathname === '/' ? 'index.html' : url.pathname));
    const body = file.startsWith(PUBLIC) ? await readFile(file).catch(() => null) : null;
    if (!body) return json(response, 404, { error: { message: 'Not found' } });
    response.writeHead(200, { 'content-type': TYPES[file.slice(file.lastIndexOf('.'))] ?? 'application/octet-stream' });
    return response.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  track(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return { base: `http://127.0.0.1:${server.address().port}`, immich, store };
}
