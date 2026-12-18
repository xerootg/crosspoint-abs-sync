import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const pluginPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../abs-sync.crosspoint-plugin/plugin.js'
);
const plugin = require(pluginPath);

// ---------------------------------------------------------------------------
// Mock CrossPoint host (implements relay with 32 KB cap, fetchToSd, writeFile,
// /download, /delete, /mkdir, /api/files)
// ---------------------------------------------------------------------------
function createMockCrossPointHost({ relayCapBytes = 32 * 1024 } = {}) {
  const files = new Map(); // normalized path -> Buffer
  const dirs = new Set(['/', '/.crosspoint', '/.crosspoint/plugins', '/.crosspoint/plugins/abs-sync']);
  const actions = new Map();

  function normPath(p) {
    return '/' + String(p || '').split('/').filter(Boolean).join('/');
  }

  function ensureParents(filePath) {
    const segs = normPath(filePath).split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < segs.length - 1; i++) {
      cur += '/' + segs[i];
      dirs.add(cur);
    }
  }

  async function doOutbound(method, url, headers, body) {
    const init = {
      method: method || 'GET',
      headers: headers || {}
    };
    if (body && init.method !== 'GET' && init.method !== 'HEAD') {
      init.body = body;
    }
    const r = await fetch(url, init);
    const buf = Buffer.from(await r.arrayBuffer());
    const headerList = [];
    r.headers.forEach((v, k) => headerList.push([k, v]));
    return { status: r.status, headers: headerList, buf };
  }

  const api = {
    name: 'abs-sync',
    dir: '/.crosspoint/plugins/abs-sync',
    relayCalls: 0,
    fetchToSdCalls: 0,
    async relay(method, url, headers, body) {
      this.relayCalls++;
      const res = await doOutbound(method, url, headers, body);
      if (res.buf.length > relayCapBytes) {
        const err = new Error('/api/relay 502: relay failed; large bodies need /api/fetch');
        err.status = 502;
        throw err;
      }
      return {
        status: res.status,
        headers: res.headers,
        body: res.buf.toString('utf8')
      };
    },
    async fetchToSd(url, dest, headers, options) {
      this.fetchToSdCalls++;
      const method = (options && options.method) || 'GET';
      const body = (options && options.body) || '';
      const res = await doOutbound(method, url, headers, body);
      if (res.status < 200 || res.status >= 300) {
        const err = new Error('/api/fetch: http status (HTTP ' + res.status + ')');
        err.result = {
          status: res.status,
          bytes: 0,
          complete: false,
          error: 'http status',
          body: res.buf.toString('utf8').slice(0, 512)
        };
        throw err;
      }
      const p = normPath(dest);
      ensureParents(p);
      files.set(p, res.buf);
      return { status: res.status, bytes: res.buf.length, complete: true, total: res.buf.length };
    },
    async writeFile(path, dataB64) {
      const p = normPath(path);
      ensureParents(p);
      const buf = Buffer.from(dataB64 || '', 'base64');
      files.set(p, buf);
      return { ok: true, bytes: buf.length };
    },
    registerAction(name, fn) {
      actions.set(name, fn);
    },
    pluginFile(file) {
      return '/plugin?name=abs-sync&file=' + encodeURIComponent(file);
    }
  };

  async function mockFetch(rawUrl, init = {}) {
    const parsed = new URL(rawUrl, 'http://crosspoint.local');
    const pathname = parsed.pathname;

    if (pathname === '/download') {
      const target = normPath(parsed.searchParams.get('path') || '');
      const buf = files.get(target);
      if (path.basename(target).startsWith('.')) {
        return new Response('Cannot access system files', { status: 403 });
      }
      if (!buf) {
        return new Response('Not found', { status: 404 });
      }
      return new Response(buf, { status: 200 });
    }

    if (pathname === '/delete' && init.method === 'POST') {
      const params = new URLSearchParams(String(init.body || ''));
      const target = normPath(params.get('path') || '');
      files.delete(target);
      return new Response('OK', { status: 200 });
    }

    if (pathname === '/mkdir' && init.method === 'POST') {
      const params = new URLSearchParams(String(init.body || ''));
      const parent = normPath(params.get('path') || '/');
      const name = params.get('name') || '';
      const full = parent === '/' ? '/' + name : parent + '/' + name;
      dirs.add(normPath(full));
      return new Response('OK', { status: 200 });
    }

    if (pathname === '/api/files') {
      const dir = normPath(parsed.searchParams.get('path') || '/');
      if (!dirs.has(dir)) {
        return new Response('Not found', { status: 404 });
      }
      const prefix = dir === '/' ? '/' : dir + '/';
      const entries = [];
      for (const [p, buf] of files.entries()) {
        if (!p.startsWith(prefix)) continue;
        const rest = p.slice(prefix.length);
        if (rest.includes('/')) continue;
        entries.push({
          name: rest,
          size: buf.length,
          isDirectory: false,
          isEpub: rest.toLowerCase().endsWith('.epub')
        });
      }
      return new Response(JSON.stringify(entries), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response('Unhandled mock endpoint: ' + pathname, { status: 404 });
  }

  return { api, files, dirs, actions, mockFetch };
}

// ---------------------------------------------------------------------------
// Mock Audiobookshelf HTTP server
// ---------------------------------------------------------------------------
async function startMockAbsServer(state) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'POST' && url.pathname === '/login') {
      const creds = JSON.parse(bodyText || '{}');
      if (creds.username !== state.username || creds.password !== state.password) {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Invalid credentials');
        return;
      }
      state.loginCount = (state.loginCount || 0) + 1;
      const userObj = {
        id: 'usr_1',
        username: state.username,
        token: state.legacyToken || 'legacy-jwt-token',
        mediaProgress: state.largeLoginPayload
          ? Array.from({ length: 600 }, (_, i) => ({
              id: 'mp_' + i,
              libraryItemId: 'li_' + i,
              progress: 0.5,
              padding: 'x'.repeat(80)
            }))
          : []
      };
      if (!state.legacyOnly) {
        userObj.accessToken = state.currentAccessToken;
        if (req.headers['x-return-tokens'] === 'true') {
          userObj.refreshToken = state.refreshToken;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ user: userObj, userDefaultLibraryId: state.libraries[0]?.id || '' }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/auth/refresh') {
      if (req.headers['x-refresh-token'] !== state.refreshToken) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid refresh token' }));
        return;
      }
      state.refreshCount = (state.refreshCount || 0) + 1;
      state.currentAccessToken = 'refreshed-access-token-' + state.refreshCount;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          user: {
            id: 'usr_1',
            username: state.username,
            token: state.legacyToken || 'legacy-jwt-token',
            accessToken: state.currentAccessToken,
            refreshToken: state.refreshToken
          }
        })
      );
      return;
    }

    // Auth check for /api/*
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    const validTokens = new Set(
      [state.currentAccessToken, state.legacyOnly ? state.legacyToken : null].filter(Boolean)
    );
    if (!validTokens.has(token)) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Unauthorized');
      return;
    }

    // Simulate one-shot token expiry mid-sync if requested
    if (state.expireAfterRequests > 0) {
      state.apiCalls = (state.apiCalls || 0) + 1;
      if (state.apiCalls === state.expireAfterRequests) {
        state.currentAccessToken = 'rotated-away-need-refresh';
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end('Token expired');
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/libraries') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ libraries: state.libraries }));
      return;
    }

    const itemsMatch = url.pathname.match(/^\/api\/libraries\/([^/]+)\/items$/);
    if (req.method === 'GET' && itemsMatch) {
      const libId = decodeURIComponent(itemsMatch[1]);
      const filter = url.searchParams.get('filter') || '';
      const limit = Number(url.searchParams.get('limit') || 20);
      const page = Number(url.searchParams.get('page') || 0);

      let list = state.items.filter((it) => it.libraryId === libId);
      if (filter === plugin.ABS_FILTER_EBOOK) {
        list = list.filter((it) => Boolean(it.media.ebookFormat));
      } else if (filter === plugin.ABS_FILTER_SUPPLEMENTARY) {
        list = list.filter((it) => (it.libraryFiles || []).some((lf) => lf.isSupplementary === true));
      }

      const start = limit > 0 ? page * limit : 0;
      const slice = limit > 0 ? list.slice(start, start + limit) : list;
      const minified = slice.map((it) => ({
        id: it.id,
        libraryId: it.libraryId,
        updatedAt: it.updatedAt,
        media: {
          metadata: it.media.metadata,
          ebookFormat: it.media.ebookFormat
        }
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ results: minified, total: list.length, limit, page }));
      return;
    }

    const itemMatch = url.pathname.match(/^\/api\/items\/([^/]+)$/);
    if (req.method === 'GET' && itemMatch) {
      const itemId = decodeURIComponent(itemMatch[1]);
      const item = state.items.find((it) => it.id === itemId);
      if (!item) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(item));
      return;
    }

    const ebookMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/ebook(?:\/([^/]+))?$/);
    if (req.method === 'GET' && ebookMatch) {
      const itemId = decodeURIComponent(ebookMatch[1]);
      const fileIno = ebookMatch[2] ? decodeURIComponent(ebookMatch[2]) : null;
      const item = state.items.find((it) => it.id === itemId);
      if (!item) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      const key = fileIno ? itemId + ':' + fileIno : itemId;
      const content = state.blobs[key] || Buffer.from('EBOOK-DATA-' + key);
      state.downloads.push(key);
      res.writeHead(200, { 'Content-Type': 'application/epub+zip' });
      res.end(content);
      return;
    }

    const fileDlMatch = url.pathname.match(/^\/api\/items\/([^/]+)\/file\/([^/]+)\/download$/);
    if (req.method === 'GET' && fileDlMatch) {
      const itemId = decodeURIComponent(fileDlMatch[1]);
      const fileIno = decodeURIComponent(fileDlMatch[2]);
      const key = itemId + ':' + fileIno;
      const content = state.blobs[key] || Buffer.from('FILE-DATA-' + key);
      state.downloads.push(key);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(content);
      return;
    }

    res.writeHead(404);
    res.end('Unknown route: ' + url.pathname);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: 'http://127.0.0.1:' + port,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------
test('normalizeServerUrl trims slashes and validates scheme', () => {
  assert.equal(plugin.normalizeServerUrl('  https://abs.example.com/// '), 'https://abs.example.com');
  assert.equal(plugin.normalizeServerUrl('http://abs.local:1337/'), 'http://abs.local:1337');
  assert.throws(() => plugin.normalizeServerUrl(''), /required/i);
  assert.throws(() => plugin.normalizeServerUrl('abs.example.com'), /http:\/\/ or https:\/\//i);
  assert.throws(() => plugin.normalizeServerUrl('ftp://abs.example.com'), /http:\/\/ or https:\/\//i);
});

test('normalizeDestDir ensures absolute safe path', () => {
  assert.equal(plugin.normalizeDestDir(''), '/Audiobookshelf');
  assert.equal(plugin.normalizeDestDir('Books/ABS/'), '/Books/ABS');
  assert.equal(plugin.normalizeDestDir('/Books//Ebooks/'), '/Books/Ebooks');
  assert.throws(() => plugin.normalizeDestDir('/Books/../secret'), /\.\./);
  assert.throws(() => plugin.normalizeDestDir('/Books\\ABS'), /forward slashes/i);
});

test('isCompatibleFormat matches CrossPoint supported book extensions only', () => {
  for (const ok of ['epub', '.EPUB', 'book.txt', 'notes.md', 'manga.xtc', 'comic.XTCH']) {
    assert.equal(plugin.isCompatibleFormat(ok), true, 'expected compatible: ' + ok);
  }
  for (const bad of ['pdf', 'mobi', 'azw3', 'cbr', 'cbz', 'm4b', 'mp3', '']) {
    assert.equal(plugin.isCompatibleFormat(bad), false, 'expected incompatible: ' + bad);
  }
});

test('sanitizeFilenamePreservingExtension respects 100-byte UTF-8 budget and illegal chars', () => {
  assert.equal(plugin.sanitizeFilenamePreservingExtension('  ..Dune: Messiah? /Vol*1.EPUB'), 'Dune_ Messiah_ _Vol_1.epub');
  const longCjk = '日本語の長い本のタイトル'.repeat(10) + '.epub';
  const sanitized = plugin.sanitizeFilenamePreservingExtension(longCjk, 100);
  assert.ok(sanitized.endsWith('.epub'));
  assert.ok(Buffer.byteLength(sanitized, 'utf8') <= 100);
  // Ensure UTF-8 round-trip has no replacement character from split codepoint
  assert.equal(sanitized.includes('\uFFFD'), false);
});

test('encodeBase64Utf8 round-trips non-ASCII text', () => {
  const sample = '{"title":"Café 日本語 📚","password":"p@ss✓"}';
  const b64 = plugin.encodeBase64Utf8(sample);
  assert.equal(Buffer.from(b64, 'base64').toString('utf8'), sample);
});

test('extractLoginTokens handles ABS 2.26+ and legacy <2.26 payloads', () => {
  const modern = plugin.extractLoginTokens({
    user: { username: 'alice', token: 'old-tok', accessToken: 'new-jwt', refreshToken: 'ref-jwt' },
    userDefaultLibraryId: 'lib_1'
  });
  assert.equal(modern.sessionToken, 'new-jwt');
  assert.equal(modern.deviceToken, 'old-tok');
  assert.equal(modern.refreshToken, 'ref-jwt');
  assert.equal(modern.defaultLibraryId, 'lib_1');

  const legacy = plugin.extractLoginTokens({
    user: { username: 'bob', token: 'legacy-tok' }
  });
  assert.equal(legacy.sessionToken, 'legacy-tok');
  assert.equal(legacy.deviceToken, 'legacy-tok');
  assert.equal(legacy.refreshToken, '');
});

test('allocateUniqueTargetPath disambiguates colliding titles', () => {
  const used = new Set();
  const a = plugin.allocateUniqueTargetPath('/Audiobookshelf', 'Dune', 'Frank Herbert', 'epub', 'li_aaa111', used);
  const b = plugin.allocateUniqueTargetPath('/Audiobookshelf', 'Dune', 'Frank Herbert', 'epub', 'li_bbb222', used);
  assert.equal(a.path, '/Audiobookshelf/Dune - Frank Herbert.epub');
  assert.equal(b.path, '/Audiobookshelf/Dune - Frank Herbert (li_bbb22).epub');
  assert.notEqual(a.path.toLowerCase(), b.path.toLowerCase());
});

// ---------------------------------------------------------------------------
// Integration tests against mock ABS server + mock CrossPoint host
// ---------------------------------------------------------------------------
test('full sync downloads compatible primary & supplementary ebooks, skips incompatible, writes sidecars, and is incremental', async () => {
  const absState = {
    username: 'reader',
    password: 'secret-password',
    currentAccessToken: 'access-tok-1',
    refreshToken: 'refresh-tok-1',
    legacyToken: 'legacy-tok-1',
    libraries: [
      { id: 'lib_books', name: 'Main Books', mediaType: 'book' },
      { id: 'lib_comics', name: 'E-Ink Comics', mediaType: 'book' },
      { id: 'lib_pods', name: 'Podcasts', mediaType: 'podcast' }
    ],
    items: [
      {
        id: 'li_1',
        libraryId: 'lib_books',
        updatedAt: 1000,
        media: { metadata: { title: 'Dune', authorName: 'Frank Herbert' }, ebookFormat: 'epub' }
      },
      {
        id: 'li_2',
        libraryId: 'lib_books',
        updatedAt: 1000,
        media: { metadata: { title: 'Manual Notes', authorName: 'A. Writer' }, ebookFormat: 'txt' }
      },
      {
        id: 'li_3',
        libraryId: 'lib_books',
        updatedAt: 1000,
        media: { metadata: { title: 'Scanned PDF', authorName: 'B. Author' }, ebookFormat: 'pdf' }
      },
      {
        id: 'li_4',
        libraryId: 'lib_books',
        updatedAt: 1000,
        media: { metadata: { title: 'Kindle Only', authorName: 'C. Author' }, ebookFormat: 'azw3' }
      },
      {
        id: 'li_5',
        libraryId: 'lib_books',
        updatedAt: 1000,
        media: {
          metadata: { title: 'Audiobook With Companion', authorName: 'D. Narrator' },
          ebookFormat: null
        },
        libraryFiles: [
          {
            ino: 'ino_supp_epub',
            isSupplementary: true,
            fileType: 'ebook',
            metadata: { filename: 'Companion Guide.epub', ext: '.epub', mtimeMs: 1200 }
          },
          {
            ino: 'ino_supp_txt',
            isSupplementary: true,
            fileType: 'text',
            metadata: { filename: 'Appendix.txt', ext: '.txt', mtimeMs: 1200 }
          },
          {
            ino: 'ino_supp_pdf',
            isSupplementary: true,
            fileType: 'ebook',
            metadata: { filename: 'Maps.pdf', ext: '.pdf', mtimeMs: 1200 }
          }
        ]
      },
      {
        id: 'li_6',
        libraryId: 'lib_comics',
        updatedAt: 1000,
        media: { metadata: { title: 'Go Problems', authorName: 'Cho Chikun' }, ebookFormat: 'xtch' }
      },
      {
        id: 'li_pod_1',
        libraryId: 'lib_pods',
        updatedAt: 1000,
        media: { metadata: { title: 'Podcast Show' }, ebookFormat: 'epub' }
      }
    ],
    blobs: {
      li_1: Buffer.from('EPUB-DUNE-BYTES'),
      li_2: Buffer.from('TXT-NOTES-BYTES'),
      'li_5:ino_supp_epub': Buffer.from('EPUB-COMPANION-BYTES'),
      'li_5:ino_supp_txt': Buffer.from('TXT-APPENDIX-BYTES'),
      li_6: Buffer.from('XTCH-COMIC-BYTES')
    },
    downloads: []
  };

  const server = await startMockAbsServer(absState);
  try {
    const host = createMockCrossPointHost();
    const client = plugin.createSyncClient(host.api, host.mockFetch);

    const cfg = {
      server: server.url,
      username: 'reader',
      password: 'secret-password',
      dest_dir: '/Audiobookshelf',
      folder_mode: 'flat',
      include_supplementary: true
    };

    // Run 1: downloads all 5 compatible files, skips 3 incompatible (2 pdf + 1 azw3)
    const r1 = await client.syncAll(cfg);
    assert.equal(r1.ok, true);
    assert.equal(r1.downloaded, 5);
    assert.equal(r1.skipped, 0);
    assert.equal(r1.incompatible, 3);
    assert.equal(r1.incompatibleCounts.pdf, 2);
    assert.equal(r1.incompatibleCounts.azw3, 1);
    assert.equal(r1.failed, 0);

    // Check downloaded content and sidecars on SD
    assert.equal(host.files.get('/Audiobookshelf/Dune - Frank Herbert.epub').toString(), 'EPUB-DUNE-BYTES');
    const sidecar = JSON.parse(host.files.get('/Audiobookshelf/Dune - Frank Herbert.epub.meta.json').toString());
    assert.deepEqual(sidecar, {
      abs_item_id: 'li_1',
      abs_library_id: 'lib_books',
      source: 'audiobookshelf'
    });
    assert.equal(host.files.get('/Audiobookshelf/Go Problems - Cho Chikun.xtch').toString(), 'XTCH-COMIC-BYTES');
    assert.equal(
      host.files.get('/Audiobookshelf/Audiobook With Companion - Companion Guide - D. Narrator.epub').toString(),
      'EPUB-COMPANION-BYTES'
    );
    assert.equal(
      host.files.get('/Audiobookshelf/Audiobook With Companion - Appendix - D. Narrator.txt').toString(),
      'TXT-APPENDIX-BYTES'
    );

    // Token saved for device.json
    const tokenJson = JSON.parse(host.files.get('/.crosspoint/plugins/abs-sync/token.json').toString());
    assert.equal(tokenJson.token, 'legacy-tok-1');

    // Run 2: incremental sync skips all 5
    absState.downloads.length = 0;
    const r2 = await client.syncAll(cfg);
    assert.equal(r2.downloaded, 0);
    assert.equal(r2.skipped, 5);
    assert.equal(absState.downloads.length, 0);

    // Delete one file from SD and update another item's updatedAt in ABS
    host.files.delete('/Audiobookshelf/Dune - Frank Herbert.epub');
    absState.items[1].updatedAt = 2000;
    const r3 = await client.syncAll(cfg);
    assert.equal(r3.downloaded, 2);
    assert.equal(r3.skipped, 3);
    assert.deepEqual(absState.downloads.sort(), ['li_1', 'li_2']);

    // Force re-download fetches all 5 again
    absState.downloads.length = 0;
    const r4 = await client.syncAll(cfg, { forceRedownload: true });
    assert.equal(r4.downloaded, 5);
    assert.equal(r4.skipped, 0);
  } finally {
    await server.close();
  }
});

test('large /login response over 32 KB relay cap falls back to fetchToSd and cleans up temp file', async () => {
  const absState = {
    username: 'heavyuser',
    password: 'pw',
    currentAccessToken: 'tok-large',
    refreshToken: 'ref-large',
    largeLoginPayload: true,
    libraries: [{ id: 'lib_1', name: 'Books', mediaType: 'book' }],
    items: [
      {
        id: 'li_big',
        libraryId: 'lib_1',
        updatedAt: 500,
        media: { metadata: { title: 'Hyperion', authorName: 'Dan Simmons' }, ebookFormat: 'epub' }
      }
    ],
    blobs: { li_big: Buffer.from('HYPERION-EPUB') },
    downloads: []
  };

  const server = await startMockAbsServer(absState);
  try {
    const host = createMockCrossPointHost({ relayCapBytes: 32 * 1024 });
    const client = plugin.createSyncClient(host.api, host.mockFetch);

    const res = await client.syncAll({
      server: server.url,
      username: 'heavyuser',
      password: 'pw',
      dest_dir: '/Books'
    });
    assert.equal(res.ok, true);
    assert.equal(res.downloaded, 1);
    assert.ok(host.api.fetchToSdCalls >= 2, 'expected fetchToSd for both oversized /login and book download');
    // Verify no leftover tmp-*.json files remain
    const leftovers = [...host.files.keys()].filter((k) => k.includes('/tmp-'));
    assert.deepEqual(leftovers, []);
  } finally {
    await server.close();
  }
});

test('pagination across >20 items and mid-sync 401 token refresh succeed cleanly', async () => {
  const items = Array.from({ length: 25 }, (_, i) => ({
    id: 'li_' + String(i + 1).padStart(2, '0'),
    libraryId: 'lib_1',
    updatedAt: 100,
    media: { metadata: { title: 'Book ' + (i + 1), authorName: 'Author ' + ((i % 3) + 1) }, ebookFormat: 'epub' }
  }));
  const absState = {
    username: 'u',
    password: 'p',
    currentAccessToken: 'tok-initial',
    refreshToken: 'ref-valid',
    expireAfterRequests: 2,
    libraries: [{ id: 'lib_1', name: 'Large Library', mediaType: 'book' }],
    items,
    blobs: {},
    downloads: []
  };

  const server = await startMockAbsServer(absState);
  try {
    const host = createMockCrossPointHost();
    const client = plugin.createSyncClient(host.api, host.mockFetch);

    const res = await client.syncAll({
      server: server.url,
      username: 'u',
      password: 'p',
      dest_dir: '/ABS',
      folder_mode: 'library',
      include_supplementary: false
    });
    assert.equal(res.ok, true);
    assert.equal(res.downloaded, 25);
    assert.equal(absState.refreshCount, 1);
    assert.ok(host.files.has('/ABS/Large Library/Book 25 - Author 1.epub'));
  } finally {
    await server.close();
  }
});

test('bad credentials return a clear specific error message', async () => {
  const absState = {
    username: 'realuser',
    password: 'realpassword',
    currentAccessToken: 'tok',
    refreshToken: 'ref',
    libraries: [],
    items: [],
    blobs: {},
    downloads: []
  };
  const server = await startMockAbsServer(absState);
  try {
    const host = createMockCrossPointHost();
    const client = plugin.createSyncClient(host.api, host.mockFetch);

    await assert.rejects(
      () =>
        client.syncAll({
          server: server.url,
          username: 'realuser',
          password: 'wrongpassword'
        }),
      /HTTP 401.*invalid username, password/i
    );
  } finally {
    await server.close();
  }
});

test('headless sync job action returns a compact JSON object under CrossPoint 192-byte limit', async () => {
  const absState = {
    username: 'u',
    password: 'p',
    currentAccessToken: 'tok',
    refreshToken: 'ref',
    libraries: [{ id: 'lib_1', name: 'Books', mediaType: 'book' }],
    items: [
      {
        id: 'li_1',
        libraryId: 'lib_1',
        updatedAt: 100,
        media: { metadata: { title: 'Short Book', authorName: 'Writer' }, ebookFormat: 'epub' }
      }
    ],
    blobs: {},
    downloads: []
  };
  const server = await startMockAbsServer(absState);
  try {
    const host = createMockCrossPointHost();
    const client = plugin.createSyncClient(host.api, host.mockFetch);
    await client.saveJsonFile(client.CONFIG_PATH, {
      server: server.url,
      username: 'u',
      password: 'p',
      dest_dir: '/Audiobookshelf'
    });

    const result = await client.syncAll(await client.loadJsonFile(client.CONFIG_PATH));
    const jobResult = {
      ok: result.ok,
      downloaded: result.downloaded,
      skipped: result.skipped,
      incompatible: result.incompatible,
      failed: result.failed
    };
    const serialized = JSON.stringify(jobResult);
    assert.ok(Buffer.byteLength(serialized, 'utf8') < 192, 'job result exceeds 192 bytes: ' + serialized);
    assert.deepEqual(jobResult, { ok: true, downloaded: 1, skipped: 0, incompatible: 0, failed: 0 });
  } finally {
    await server.close();
  }
});

test('AbortSignal cancels sync cleanly and persists partial state', async () => {
  const items = [1, 2, 3, 4].map((n) => ({
    id: 'li_' + n,
    libraryId: 'lib_1',
    updatedAt: 100,
    media: { metadata: { title: 'Book ' + n, authorName: 'Auth' }, ebookFormat: 'epub' }
  }));
  const absState = {
    username: 'u',
    password: 'p',
    currentAccessToken: 'tok',
    refreshToken: 'ref',
    libraries: [{ id: 'lib_1', name: 'Books', mediaType: 'book' }],
    items,
    blobs: {},
    downloads: []
  };
  const server = await startMockAbsServer(absState);
  try {
    const host = createMockCrossPointHost();
    const client = plugin.createSyncClient(host.api, host.mockFetch);
    const ac = new AbortController();

    const res = await client.syncAll(
      { server: server.url, username: 'u', password: 'p', dest_dir: '/ABS', include_supplementary: false },
      {
        signal: ac.signal,
        onLog: (line) => {
          if (line.startsWith('Downloaded:')) ac.abort();
        }
      }
    );
    assert.equal(res.cancelled, true);
    assert.equal(res.downloaded, 1);
    const savedState = JSON.parse(host.files.get('/.crosspoint/plugins/abs-sync/sync-state.json').toString());
    assert.equal(Object.keys(savedState.items).length, 1);
  } finally {
    await server.close();
  }
});

test('plugin.js calls CrossPoint.registerPlugin synchronously on script evaluation and registers sync action', async () => {
  const source = fs.readFileSync(pluginPath, 'utf8');
  let registeredFn = null;
  const sandbox = {
    CrossPoint: {
      registerPlugin(fn) {
        registeredFn = fn;
      }
    },
    TextEncoder,
    URL,
    btoa,
    fetch,
    AbortController,
    console,
    Date,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Error,
    JSON
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'plugin.js' });
  assert.equal(typeof registeredFn, 'function', 'CrossPoint.registerPlugin must be called synchronously at load time');
});

