/*
 * Audiobookshelf Sync plugin for CrossPoint Reader
 * Copyright (C) 2026 xerootg
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 of the License.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */
(function (root) {
  'use strict';

  const DEFAULT_DEST_DIR = '/Audiobookshelf';
  const PAGE_LIMIT = 20;
  const STATE_SAVE_INTERVAL = 5;
  const MAX_FILENAME_BYTES = 100;
  const MAX_FOLDER_BYTES = 64;

  // CrossPoint native book extensions (lib/FsHelpers/FsHelpers.cpp)
  const COMPATIBLE_EXTENSIONS = new Set(['epub', 'txt', 'md', 'xtc', 'xtch']);

  // Base64-encoded Audiobookshelf filter values:
  //   btoa('ebook')         -> 'ZWJvb2s='
  //   btoa('supplementary') -> 'c3VwcGxlbWVudGFyeQ=='
  const ABS_FILTER_EBOOK = 'ebooks.ZWJvb2s=';
  const ABS_FILTER_SUPPLEMENTARY = 'ebooks.c3VwcGxlbWVudGFyeQ==';

  function encodeBase64Utf8(value) {
    const bytes = new TextEncoder().encode(String(value));
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  function normalizeServerUrl(raw) {
    const trimmed = String(raw || '').trim().replace(/\/+$/, '');
    if (!trimmed) {
      throw new Error('Server URL is required. Enter the full Audiobookshelf URL (for example, https://abs.example.com).');
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch (e) {
      throw new Error('Server URL is invalid. Include http:// or https:// (for example, https://abs.example.com).');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('Server URL must start with http:// or https://.');
    }
    return trimmed;
  }

  function normalizeDestDir(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return DEFAULT_DEST_DIR;
    const withLeading = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
    const segments = withLeading.split('/').filter((s) => s.length > 0);
    for (const seg of segments) {
      if (seg === '.' || seg === '..') {
        throw new Error('Destination folder cannot contain "." or ".." path segments.');
      }
      if (seg.includes('\\')) {
        throw new Error('Destination folder must use forward slashes ("/").');
      }
    }
    return segments.length ? '/' + segments.join('/') : DEFAULT_DEST_DIR;
  }

  function extractExtension(formatOrFilename) {
    if (!formatOrFilename) return '';
    const str = String(formatOrFilename).trim().toLowerCase();
    if (!str) return '';
    // Bare format string such as "epub" or ".epub"
    if (!str.includes('/') && !str.includes('\\')) {
      if (!str.includes('.')) return str;
      const dot = str.lastIndexOf('.');
      return dot >= 0 ? str.slice(dot + 1) : '';
    }
    const base = str.slice(Math.max(str.lastIndexOf('/'), str.lastIndexOf('\\')) + 1);
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(dot + 1) : '';
  }

  function isCompatibleFormat(formatOrFilename) {
    const ext = extractExtension(formatOrFilename);
    return ext.length > 0 && COMPATIBLE_EXTENSIONS.has(ext);
  }

  function utf8ByteLength(str) {
    return new TextEncoder().encode(str).length;
  }

  function sanitizeRange(text, maxBytes, fallback) {
    const str = String(text || '');
    const encoder = new TextEncoder();
    // Skip leading spaces and dots
    let start = 0;
    while (start < str.length && (str[start] === ' ' || str[start] === '.')) {
      start++;
    }
    let out = '';
    let byteCount = 0;
    const illegal = new Set(['/', '\\', ':', '*', '?', '"', '<', '>', '|']);

    for (const ch of str.slice(start)) {
      const code = ch.codePointAt(0);
      let piece = '';
      if (illegal.has(ch)) {
        piece = '_';
      } else if (code >= 128 || (code >= 32 && code < 127)) {
        piece = ch;
      } else {
        continue;
      }
      const pieceBytes = encoder.encode(piece).length;
      if (byteCount + pieceBytes > maxBytes) break;
      out += piece;
      byteCount += pieceBytes;
    }

    out = out.replace(/[ .]+$/, '');
    return out || fallback;
  }

  function sanitizeFilenamePreservingExtension(name, maxBytes = MAX_FILENAME_BYTES) {
    const str = String(name || '');
    const dot = str.lastIndexOf('.');
    const ext = dot > 0 ? str.slice(dot) : '';
    const hasConvExt =
      dot > 0 &&
      ext.length >= 2 &&
      ext.length <= 16 &&
      /^\.[A-Za-z0-9]+$/.test(ext);

    if (!hasConvExt || utf8ByteLength(ext) >= maxBytes) {
      return sanitizeRange(str, maxBytes, 'book');
    }

    const stemBudget = maxBytes - utf8ByteLength(ext);
    const stem = sanitizeRange(str.slice(0, dot), stemBudget, 'book');
    return stem + ext.toLowerCase();
  }

  function sanitizeFolderSegment(name, maxBytes = MAX_FOLDER_BYTES) {
    return sanitizeRange(name, maxBytes, 'Unknown');
  }

  function buildBookFilename(title, author, ext, suffix) {
    const cleanExt = extractExtension(ext) || 'epub';
    const cleanTitle = String(title || '').trim() || 'Untitled';
    const cleanAuthor = String(author || '').trim();
    const base = cleanAuthor ? cleanTitle + ' - ' + cleanAuthor : cleanTitle;
    const tag = suffix ? ' (' + suffix + ')' : '';
    const extPart = '.' + cleanExt;
    const tagBytes = utf8ByteLength(tag);
    const extBytes = utf8ByteLength(extPart);
    const stemBudget = Math.max(8, MAX_FILENAME_BYTES - extBytes - tagBytes);
    const sanitizedStem = sanitizeRange(base, stemBudget, 'book');
    return sanitizedStem + tag + extPart;
  }

  function allocateUniqueTargetPath(dir, title, author, ext, shortId, usedLowerPaths) {
    const normalizedDir = normalizeDestDir(dir);
    let filename = buildBookFilename(title, author, ext, '');
    let fullPath = normalizedDir + '/' + filename;

    if (!usedLowerPaths.has(fullPath.toLowerCase())) {
      usedLowerPaths.add(fullPath.toLowerCase());
      return { dir: normalizedDir, filename, path: fullPath };
    }

    const shortTag = sanitizeRange(String(shortId || 'dup').slice(0, 8), 10, 'dup');
    filename = buildBookFilename(title, author, ext, shortTag);
    fullPath = normalizedDir + '/' + filename;

    let counter = 2;
    while (usedLowerPaths.has(fullPath.toLowerCase())) {
      filename = buildBookFilename(title, author, ext, shortTag + '-' + counter);
      fullPath = normalizedDir + '/' + filename;
      counter++;
    }
    usedLowerPaths.add(fullPath.toLowerCase());
    return { dir: normalizedDir, filename, path: fullPath };
  }

  function extractLoginTokens(payload) {
    if (!payload || typeof payload !== 'object' || !payload.user) {
      return null;
    }
    const user = payload.user;
    const accessToken = typeof user.accessToken === 'string' && user.accessToken ? user.accessToken : '';
    const legacyToken = typeof user.token === 'string' && user.token ? user.token : '';
    const refreshToken = typeof user.refreshToken === 'string' && user.refreshToken ? user.refreshToken : '';
    const sessionToken = accessToken || legacyToken;
    const deviceToken = legacyToken || accessToken;
    if (!sessionToken) return null;

    return {
      sessionToken,
      refreshToken,
      deviceToken,
      defaultLibraryId: typeof payload.userDefaultLibraryId === 'string' ? payload.userDefaultLibraryId : '',
      username: typeof user.username === 'string' ? user.username : ''
    };
  }

  function getItemTitle(item) {
    return (
      (item && item.media && item.media.metadata && item.media.metadata.title) ||
      (item && item.relPath) ||
      'Untitled'
    );
  }

  function getItemAuthor(item) {
    const meta = item && item.media && item.media.metadata;
    if (!meta) return '';
    if (typeof meta.authorName === 'string' && meta.authorName.trim()) {
      return meta.authorName.trim();
    }
    if (Array.isArray(meta.authors) && meta.authors.length) {
      return meta.authors
        .map((a) => (typeof a === 'string' ? a : a && a.name))
        .filter(Boolean)
        .join(', ');
    }
    return '';
  }

  function extractPrimaryDownload(item, serverUrl, libraryId, libraryName) {
    if (!item || !item.id || !item.media) return { task: null, incompatibleFormat: null };
    const rawFormat =
      item.media.ebookFormat ||
      (item.media.ebookFile && (item.media.ebookFile.ebookFormat || (item.media.ebookFile.metadata && item.media.ebookFile.metadata.ext))) ||
      '';
    const ext = extractExtension(rawFormat);
    if (!ext) return { task: null, incompatibleFormat: null };
    if (!isCompatibleFormat(ext)) {
      return { task: null, incompatibleFormat: ext };
    }
    return {
      task: {
        key: item.id + ':primary',
        itemId: item.id,
        libraryId: libraryId || item.libraryId || '',
        libraryName: libraryName || '',
        title: getItemTitle(item),
        author: getItemAuthor(item),
        format: ext,
        updatedAt: Number(item.updatedAt || item.mtimeMs || 0),
        url: serverUrl + '/api/items/' + encodeURIComponent(item.id) + '/ebook',
        isSupplementary: false
      },
      incompatibleFormat: null
    };
  }

  function extractSupplementaryDownloads(fullItem, serverUrl, libraryId, libraryName) {
    const tasks = [];
    const incompatibleFormats = [];
    if (!fullItem || !fullItem.id || !Array.isArray(fullItem.libraryFiles)) {
      return { tasks, incompatibleFormats };
    }
    const primaryIno =
      fullItem.media && fullItem.media.ebookFile && fullItem.media.ebookFile.ino
        ? String(fullItem.media.ebookFile.ino)
        : '';
    const baseTitle = getItemTitle(fullItem);
    const author = getItemAuthor(fullItem);

    for (const lf of fullItem.libraryFiles) {
      if (!lf || !lf.ino || !lf.metadata) continue;
      if (String(lf.ino) === primaryIno) continue;
      const isSupp = lf.isSupplementary === true;
      const isEbookType = lf.fileType === 'ebook' || lf.isEBookFile === true;
      if (!isSupp && !isEbookType) continue;

      const ext = extractExtension(lf.metadata.ext || lf.metadata.filename || '');
      if (!ext) continue;
      if (!isCompatibleFormat(ext)) {
        if (isEbookType) incompatibleFormats.push(ext);
        continue;
      }

      const rawFilename = lf.metadata.filename || '';
      const fileStem = rawFilename ? rawFilename.replace(/\.[^.]+$/, '') : '';
      const displayTitle =
        fileStem && fileStem.toLowerCase() !== baseTitle.toLowerCase()
          ? baseTitle + ' - ' + fileStem
          : baseTitle;

      const url = isEbookType
        ? serverUrl + '/api/items/' + encodeURIComponent(fullItem.id) + '/ebook/' + encodeURIComponent(lf.ino)
        : serverUrl + '/api/items/' + encodeURIComponent(fullItem.id) + '/file/' + encodeURIComponent(lf.ino) + '/download';

      tasks.push({
        key: fullItem.id + ':' + String(lf.ino),
        itemId: fullItem.id,
        fileIno: String(lf.ino),
        libraryId: libraryId || fullItem.libraryId || '',
        libraryName: libraryName || '',
        title: displayTitle,
        author,
        format: ext,
        updatedAt: Number(lf.metadata.mtimeMs || fullItem.updatedAt || 0),
        url,
        isSupplementary: true
      });
    }

    return { tasks, incompatibleFormats };
  }

  function formatIncompatibleSummary(counts) {
    const parts = Object.entries(counts || {})
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([ext, n]) => n + ' ' + ext.toUpperCase());
    return parts.join(', ');
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function describeHttpError(action, status, serverDetail) {
    const detail = serverDetail ? ' (' + serverDetail + ')' : '';
    if (status === 401) {
      return action + ' failed (HTTP 401): invalid username, password, or expired session' + detail + '. Check your credentials and try again.';
    }
    if (status === 403) {
      return action + ' failed (HTTP 403): this Audiobookshelf account does not have permission for this action' + detail + '.';
    }
    if (status === 404) {
      return action + ' failed (HTTP 404): endpoint or item not found' + detail + '. Verify the Server URL points to the Audiobookshelf root.';
    }
    if (status === 429) {
      return action + ' failed (HTTP 429): Audiobookshelf rate-limited requests. Wait a minute and try again.';
    }
    if (status > 0) {
      return action + ' failed (HTTP ' + status + ')' + detail + '.';
    }
    return action + ' failed: could not reach the Audiobookshelf server. Check that your reader is on the same network and that the Server URL is reachable.';
  }

  function createSyncClient(api, fetchImpl) {
    const doFetch = fetchImpl || fetch.bind(globalThis);
    const pluginDir = api.dir || '/.crosspoint/plugins/' + (api.name || 'abs-sync');
    const CONFIG_PATH = pluginDir + '/config.json';
    const TOKEN_PATH = pluginDir + '/token.json';
    const STATE_PATH = pluginDir + '/sync-state.json';

    async function loadJsonFile(path) {
      try {
        const r = await doFetch('/download?path=' + encodeURIComponent(path));
        if (!r.ok) return null;
        const text = await r.text();
        if (!text) return null;
        return JSON.parse(text);
      } catch (e) {
        return null;
      }
    }

    async function saveJsonFile(path, obj) {
      const json = JSON.stringify(obj);
      return api.writeFile(path, encodeBase64Utf8(json));
    }

    async function deleteSdFileQuiet(path) {
      try {
        await doFetch('/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'path=' + encodeURIComponent(path)
        });
      } catch (e) {
        // Best-effort temp cleanup
      }
    }

    async function requestJson({ method, url, headers, body, tempTag }) {
      const reqMethod = (method || 'GET').toUpperCase();
      const reqHeaders = headers || {};
      const reqBody = body || '';
      let needFetchFallback = false;

      try {
        const res = await api.relay(reqMethod, url, reqHeaders, reqBody);
        if (res.status >= 200 && res.status < 300) {
          try {
            return { status: res.status, data: res.body ? JSON.parse(res.body) : null, raw: res.body || '' };
          } catch (parseErr) {
            // Relay responses over ~32 KB can be truncated mid-JSON; retry via /api/fetch
            needFetchFallback = true;
          }
        } else {
          return { status: res.status, data: null, raw: res.body || '' };
        }
      } catch (relayErr) {
        if (relayErr && (relayErr.status === 502 || /large bodies|relay failed/i.test(String(relayErr.message)))) {
          needFetchFallback = true;
        } else {
          throw relayErr;
        }
      }

      if (!needFetchFallback) {
        throw new Error('Unexpected relay error for ' + url);
      }

      const tempPath = pluginDir + '/tmp-' + (tempTag || 'resp') + '-' + Date.now() + '.json';
      try {
        await api.fetchToSd(url, tempPath, reqHeaders, reqMethod === 'GET' && !reqBody ? undefined : { method: reqMethod, body: reqBody });
        const dl = await doFetch('/download?path=' + encodeURIComponent(tempPath));
        if (!dl.ok) {
          throw new Error('Could not read temporary response file from SD card (HTTP ' + dl.status + ').');
        }
        const text = await dl.text();
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch (e) {
          throw new Error('Audiobookshelf returned invalid JSON for ' + url + '.');
        }
        return { status: 200, data: parsed, raw: text };
      } catch (fetchErr) {
        if (fetchErr && fetchErr.result && typeof fetchErr.result.status === 'number' && fetchErr.result.status > 0) {
          return {
            status: fetchErr.result.status,
            data: null,
            raw: fetchErr.result.body || fetchErr.result.error || ''
          };
        }
        throw fetchErr;
      } finally {
        await deleteSdFileQuiet(tempPath);
      }
    }

    async function login(serverUrl, username, password) {
      const server = normalizeServerUrl(serverUrl);
      if (!String(username || '').trim()) {
        throw new Error('Username is required.');
      }
      if (!String(password || '')) {
        throw new Error('Password is required.');
      }

      const res = await requestJson({
        method: 'POST',
        url: server + '/login',
        headers: {
          'Content-Type': 'application/json',
          'x-return-tokens': 'true'
        },
        body: JSON.stringify({ username: String(username).trim(), password: String(password) }),
        tempTag: 'login'
      });

      if (res.status < 200 || res.status >= 300) {
        const detail = typeof res.raw === 'string' && res.raw.length <= 160 ? res.raw.trim() : '';
        throw new Error(describeHttpError('Sign-in', res.status, detail));
      }

      const tokens = extractLoginTokens(res.data);
      if (!tokens) {
        throw new Error('Sign-in succeeded, but Audiobookshelf did not return an access token in the response.');
      }
      return tokens;
    }

    async function refreshOrRelogin(serverUrl, auth, username, password) {
      if (auth.refreshToken) {
        try {
          const res = await requestJson({
            method: 'POST',
            url: serverUrl + '/auth/refresh',
            headers: {
              'x-refresh-token': auth.refreshToken
            },
            body: '',
            tempTag: 'refresh'
          });
          if (res.status >= 200 && res.status < 300) {
            const refreshed = extractLoginTokens(res.data);
            if (refreshed) {
              auth.sessionToken = refreshed.sessionToken;
              if (refreshed.refreshToken) auth.refreshToken = refreshed.refreshToken;
              if (refreshed.deviceToken) auth.deviceToken = refreshed.deviceToken;
              return auth;
            }
          }
        } catch (e) {
          // Fall back to fresh login below
        }
      }
      const fresh = await login(serverUrl, username, password);
      auth.sessionToken = fresh.sessionToken;
      auth.refreshToken = fresh.refreshToken;
      auth.deviceToken = fresh.deviceToken;
      return auth;
    }

    async function authedJson(serverUrl, auth, creds, path, tempTag) {
      const url = serverUrl + path;
      let res = await requestJson({
        method: 'GET',
        url,
        headers: { Authorization: 'Bearer ' + auth.sessionToken },
        tempTag
      });
      if (res.status === 401 && creds) {
        await refreshOrRelogin(serverUrl, auth, creds.username, creds.password);
        res = await requestJson({
          method: 'GET',
          url,
          headers: { Authorization: 'Bearer ' + auth.sessionToken },
          tempTag
        });
      }
      if (res.status < 200 || res.status >= 300) {
        throw new Error(describeHttpError('Audiobookshelf request', res.status));
      }
      return res.data;
    }

    async function listBookLibraries(serverUrl, auth, creds) {
      const data = await authedJson(serverUrl, auth, creds, '/api/libraries', 'libs');
      const all = Array.isArray(data && data.libraries) ? data.libraries : [];
      return all
        .filter((lib) => lib && lib.mediaType === 'book' && lib.id)
        .map((lib) => ({ id: String(lib.id), name: String(lib.name || lib.id) }));
    }

    async function fetchFilteredLibraryItems(serverUrl, auth, creds, libraryId, filter, onPage, signal) {
      const items = [];
      let page = 0;
      let total = null;

      for (;;) {
        if (signal && signal.aborted) {
          throw new Error('Sync cancelled by user.');
        }
        if (onPage) onPage(page + 1);
        const query =
          '/api/libraries/' +
          encodeURIComponent(libraryId) +
          '/items?filter=' +
          encodeURIComponent(filter) +
          '&minified=1&limit=' +
          PAGE_LIMIT +
          '&page=' +
          page;
        const data = await authedJson(serverUrl, auth, creds, query, 'items');
        const results = Array.isArray(data && data.results) ? data.results : [];
        if (typeof (data && data.total) === 'number') {
          total = data.total;
        }
        items.push(...results);

        if (results.length === 0 || results.length < PAGE_LIMIT) break;
        if (total !== null && items.length >= total) break;
        page++;
      }

      return items;
    }

    async function listSdFiles(dirPath, cache) {
      const key = dirPath.toLowerCase();
      if (cache && cache.has(key)) return cache.get(key);
      const existing = new Map();
      try {
        const r = await doFetch('/api/files?path=' + encodeURIComponent(dirPath));
        if (r.ok) {
          const entries = await r.json();
          if (Array.isArray(entries)) {
            for (const entry of entries) {
              if (entry && !entry.isDirectory && entry.name) {
                existing.set(String(entry.name).toLowerCase(), Number(entry.size || 0));
              }
            }
          }
        }
      } catch (e) {
        // Directory may not exist yet
      }
      if (cache) cache.set(key, existing);
      return existing;
    }

    async function ensureSdDir(dirPath, createdCache) {
      const normalized = normalizeDestDir(dirPath);
      if (createdCache && createdCache.has(normalized.toLowerCase())) return;
      const segments = normalized.split('/').filter(Boolean);
      let parent = '/';
      for (const seg of segments) {
        const current = parent === '/' ? '/' + seg : parent + '/' + seg;
        if (!createdCache || !createdCache.has(current.toLowerCase())) {
          try {
            await doFetch('/mkdir', {
              method: 'POST',
              headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
              body: 'name=' + encodeURIComponent(seg) + '&path=' + encodeURIComponent(parent)
            });
          } catch (e) {
            // /mkdir may return 400/409 if the folder already exists; fetchToSd also creates parents
          }
          if (createdCache) createdCache.add(current.toLowerCase());
        }
        parent = current;
      }
    }

    function computeTargetDir(destDir, folderMode, task) {
      if (folderMode === 'library' && task.libraryName) {
        return destDir + '/' + sanitizeFolderSegment(task.libraryName);
      }
      if (folderMode === 'author') {
        return destDir + '/' + sanitizeFolderSegment(task.author || 'Unknown Author');
      }
      return destDir;
    }

    async function syncAll(rawConfig, options = {}) {
      const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
      const onLog = typeof options.onLog === 'function' ? options.onLog : () => {};
      const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
      const signal = options.signal || null;
      const forceRedownload = Boolean(options.forceRedownload);

      const serverUrl = normalizeServerUrl(rawConfig.server);
      const destDir = normalizeDestDir(rawConfig.dest_dir);
      const folderMode = ['flat', 'library', 'author'].includes(rawConfig.folder_mode)
        ? rawConfig.folder_mode
        : 'flat';
      const includeSupplementary = rawConfig.include_supplementary !== false;
      const selectedLibraryIds = Array.isArray(rawConfig.library_ids)
        ? rawConfig.library_ids.filter(Boolean)
        : [];
      const creds = { username: rawConfig.username, password: rawConfig.password };

      onStatus('Signing in to Audiobookshelf…');
      onProgress(0, 0);
      const auth = await login(serverUrl, creds.username, creds.password);
      onLog('Signed in as ' + (auth.username || creds.username) + '.');

      // Keep token.json current so on-device browsing (device.json) works immediately
      try {
        await saveJsonFile(TOKEN_PATH, { token: auth.deviceToken });
      } catch (e) {
        onLog('Warning: could not update token.json for on-device browsing (' + e.message + ').');
      }

      onStatus('Loading Audiobookshelf book libraries…');
      const allBookLibs = await listBookLibraries(serverUrl, auth, creds);
      if (allBookLibs.length === 0) {
        throw new Error('No book libraries were found on this Audiobookshelf account.');
      }

      const targetLibs = selectedLibraryIds.length
        ? allBookLibs.filter((l) => selectedLibraryIds.includes(l.id))
        : allBookLibs;

      if (targetLibs.length === 0) {
        throw new Error('None of the selected libraries exist on the server. Choose "All book libraries" or reload libraries.');
      }

      const resolvedDefaultLibraryId = targetLibs[0].id;
      if (!rawConfig.default_library_id && resolvedDefaultLibraryId) {
        try {
          await saveJsonFile(
            CONFIG_PATH,
            Object.assign({}, rawConfig, { default_library_id: resolvedDefaultLibraryId })
          );
        } catch (e) {
          // Non-fatal: on-device Default Library shortcut can be refreshed later
        }
      }

      const tasks = [];
      const incompatibleCounts = Object.create(null);
      const seenKeys = new Set();

      for (let i = 0; i < targetLibs.length; i++) {
        if (signal && signal.aborted) throw new Error('Sync cancelled by user.');
        const lib = targetLibs[i];
        onStatus('Scanning library ' + (i + 1) + ' of ' + targetLibs.length + ': ' + lib.name + '…');

        const primaryItems = await fetchFilteredLibraryItems(
          serverUrl,
          auth,
          creds,
          lib.id,
          ABS_FILTER_EBOOK,
          (pageNum) => {
            onStatus('Scanning ' + lib.name + ' (ebooks page ' + pageNum + ')…');
          },
          signal
        );

        for (const item of primaryItems) {
          const { task, incompatibleFormat } = extractPrimaryDownload(item, serverUrl, lib.id, lib.name);
          if (task && !seenKeys.has(task.key)) {
            seenKeys.add(task.key);
            tasks.push(task);
          } else if (incompatibleFormat) {
            incompatibleCounts[incompatibleFormat] = (incompatibleCounts[incompatibleFormat] || 0) + 1;
          }
        }

        if (includeSupplementary) {
          const suppCandidates = await fetchFilteredLibraryItems(
            serverUrl,
            auth,
            creds,
            lib.id,
            ABS_FILTER_SUPPLEMENTARY,
            (pageNum) => {
              onStatus('Scanning ' + lib.name + ' (supplementary ebooks page ' + pageNum + ')…');
            },
            signal
          );

          for (let j = 0; j < suppCandidates.length; j++) {
            if (signal && signal.aborted) throw new Error('Sync cancelled by user.');
            const cand = suppCandidates[j];
            if (!cand || !cand.id) continue;
            onStatus(
              'Checking supplementary files in ' + lib.name + ' (' + (j + 1) + ' of ' + suppCandidates.length + ')…'
            );
            const fullItem = await authedJson(
              serverUrl,
              auth,
              creds,
              '/api/items/' + encodeURIComponent(cand.id),
              'item'
            );
            const { tasks: suppTasks, incompatibleFormats } = extractSupplementaryDownloads(
              fullItem,
              serverUrl,
              lib.id,
              lib.name
            );
            for (const st of suppTasks) {
              if (!seenKeys.has(st.key)) {
                seenKeys.add(st.key);
                tasks.push(st);
              }
            }
            for (const ext of incompatibleFormats) {
              incompatibleCounts[ext] = (incompatibleCounts[ext] || 0) + 1;
            }
          }
        }
      }

      const incompatibleTotal = Object.values(incompatibleCounts).reduce((a, b) => a + b, 0);
      const incompatibleLabel = formatIncompatibleSummary(incompatibleCounts);

      if (tasks.length === 0) {
        const msg = incompatibleTotal
          ? 'No compatible ebooks found. Skipped ' + incompatibleTotal + ' incompatible (' + incompatibleLabel + ').'
          : 'No compatible ebooks found in the selected Audiobookshelf libraries.';
        onStatus(msg);
        onLog(msg);
        return {
          ok: true,
          downloaded: 0,
          skipped: 0,
          incompatible: incompatibleTotal,
          incompatibleCounts,
          failed: 0,
          cancelled: false,
          total: 0
        };
      }

      onLog(
        'Found ' +
          tasks.length +
          ' compatible ebook' +
          (tasks.length === 1 ? '' : 's') +
          (incompatibleTotal ? ' (' + incompatibleTotal + ' incompatible skipped: ' + incompatibleLabel + ')' : '') +
          '.'
      );

      // Load incremental sync state
      const loadedState = await loadJsonFile(STATE_PATH);
      const syncState =
        loadedState && typeof loadedState === 'object' && loadedState.items && typeof loadedState.items === 'object'
          ? loadedState
          : { version: 1, items: {} };

      const usedLowerPaths = new Set();
      const planned = tasks.map((task) => {
        const targetDir = computeTargetDir(destDir, folderMode, task);
        const alloc = allocateUniqueTargetPath(
          targetDir,
          task.title,
          task.author,
          task.format,
          task.itemId,
          usedLowerPaths
        );
        return { task, targetDir: alloc.dir, filename: alloc.filename, path: alloc.path };
      });

      const sdFileCache = new Map();
      const createdDirs = new Set();
      let downloaded = 0;
      let skipped = 0;
      let failed = 0;
      let dirtyCount = 0;
      let cancelled = false;

      for (let idx = 0; idx < planned.length; idx++) {
        if (signal && signal.aborted) {
          cancelled = true;
          break;
        }
        const entry = planned[idx];
        const { task, targetDir, filename, path: destPath } = entry;
        onProgress(idx, planned.length);

        const existingFiles = await listSdFiles(targetDir, sdFileCache);
        const existingSize = existingFiles.get(filename.toLowerCase());
        const fileExistsOnSd = typeof existingSize === 'number' && existingSize > 0;
        const prev = syncState.items[task.key];

        if (!forceRedownload && fileExistsOnSd) {
          const prevPath = prev && (prev.p || prev.path);
          const prevUpdated = prev && (typeof prev.u === 'number' ? prev.u : prev.updatedAt);
          const isTrackedSameVersion = prev && prevPath === destPath && prevUpdated === task.updatedAt;
          const isUntrackedExisting = !prev;
          if (isTrackedSameVersion || isUntrackedExisting) {
            skipped++;
            if (isUntrackedExisting) {
              syncState.items[task.key] = { p: destPath, u: task.updatedAt };
              dirtyCount++;
            }
            onLog('Skipped (already on reader): ' + filename);
            continue;
          }
        }

        onStatus('Downloading ' + (idx + 1) + ' of ' + planned.length + ': ' + filename + '…');
        try {
          await ensureSdDir(targetDir, createdDirs);
          let fetchRes;
          try {
            fetchRes = await api.fetchToSd(task.url, destPath, {
              Authorization: 'Bearer ' + auth.sessionToken
            });
          } catch (dlErr) {
            if (dlErr && dlErr.result && dlErr.result.status === 401) {
              onLog('Session token expired during download; refreshing login…');
              await refreshOrRelogin(serverUrl, auth, creds.username, creds.password);
              fetchRes = await api.fetchToSd(task.url, destPath, {
                Authorization: 'Bearer ' + auth.sessionToken
              });
            } else {
              throw dlErr;
            }
          }

          downloaded++;
          existingFiles.set(filename.toLowerCase(), Number((fetchRes && fetchRes.bytes) || 1));

          // Write CrossPoint metadata sidecar (<book>.meta.json)
          const sidecar = {
            abs_item_id: task.itemId,
            abs_library_id: task.libraryId,
            source: 'audiobookshelf'
          };
          if (task.fileIno) sidecar.abs_file_ino = task.fileIno;
          try {
            await saveJsonFile(destPath + '.meta.json', sidecar);
          } catch (sidecarErr) {
            onLog('Warning: downloaded ' + filename + ', but could not write sidecar metadata (' + sidecarErr.message + ').');
          }

          syncState.items[task.key] = { p: destPath, u: task.updatedAt };
          dirtyCount++;

          const sizeText = fetchRes && fetchRes.bytes ? ' (' + formatBytes(fetchRes.bytes) + ')' : '';
          onLog('Downloaded: ' + destPath + sizeText);

          if (dirtyCount >= STATE_SAVE_INTERVAL) {
            try {
              await saveJsonFile(STATE_PATH, syncState);
              dirtyCount = 0;
            } catch (e) {
              // Retry at end
            }
          }
        } catch (err) {
          failed++;
          const status = err && err.result && err.result.status;
          const detail = status ? 'HTTP ' + status : err && err.message ? err.message : 'unknown error';
          onLog('Failed: ' + filename + ' — ' + detail);
        }
      }

      if (dirtyCount > 0) {
        try {
          await saveJsonFile(STATE_PATH, syncState);
        } catch (e) {
          onLog('Warning: could not save sync-state.json (' + e.message + ').');
        }
      }

      onProgress(cancelled ? downloaded + skipped + failed : planned.length, planned.length);

      const summaryParts = [
        downloaded + ' downloaded',
        skipped + ' already up to date'
      ];
      if (incompatibleTotal > 0) {
        summaryParts.push(incompatibleTotal + ' skipped incompatible (' + incompatibleLabel + ')');
      }
      if (failed > 0) {
        summaryParts.push(failed + ' failed');
      }

      const finalMsg = (cancelled ? 'Sync cancelled: ' : 'Sync complete: ') + summaryParts.join(', ') + '.';
      onStatus(finalMsg);
      onLog(finalMsg);

      return {
        ok: failed === 0 && !cancelled,
        downloaded,
        skipped,
        incompatible: incompatibleTotal,
        incompatibleCounts,
        failed,
        cancelled,
        total: planned.length
      };
    }

    return {
      CONFIG_PATH,
      TOKEN_PATH,
      STATE_PATH,
      loadJsonFile,
      saveJsonFile,
      requestJson,
      login,
      listBookLibraries,
      syncAll
    };
  }

  function injectStyles() {
    if (typeof document === 'undefined' || document.getElementById('abs-sync-styles')) return;
    const style = document.createElement('style');
    style.id = 'abs-sync-styles';
    style.textContent =
      '.abs-sync-status{margin:8px 0 12px;padding:10px 12px;border-radius:6px;border:1px solid var(--border-color,#d6d3d1);background:var(--accent-color-10,#f0f5f3);color:var(--font-color,#1c1917);font-size:0.95em;line-height:1.4;}' +
      '.abs-sync-status.is-error{background:var(--danger-bg,#fef2f2);border-color:var(--danger-border,#fecaca);color:var(--danger-color,#b42318);}' +
      '.abs-sync-status.is-warn{background:var(--warning-bg,#fdf6e6);border-color:var(--warning-border,#e7d4a8);color:var(--warning-text,#78561d);}' +
      '.abs-sync-progress-wrap{height:8px;width:100%;border-radius:4px;overflow:hidden;background:var(--border-color,#e7e5e4);margin:6px 0 12px;}' +
      '.abs-sync-progress-bar{height:100%;width:0%;background:var(--accent-color,#3d6652);transition:width 0.2s ease;}' +
      '.abs-sync-actions{display:flex;flex-wrap:wrap;gap:8px;padding:12px 0;}' +
      '.abs-sync-log{margin:10px 0 0;padding:10px;max-height:220px;overflow-y:auto;border-radius:6px;border:1px solid var(--border-color,#e7e5e4);background:var(--bg,#fafaf9);color:var(--font-color,#1c1917);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:0.82em;line-height:1.45;white-space:pre-wrap;word-break:break-word;}' +
      '.abs-sync-note{margin-top:10px;color:var(--muted-color,#706963);font-size:0.88em;line-height:1.45;}' +
      '.abs-sync-libs{display:flex;flex-direction:column;gap:4px;max-height:140px;overflow-y:auto;padding:4px 0;}' +
      '.abs-sync-lib-opt{display:flex;align-items:center;gap:6px;font-size:0.92em;color:var(--font-color,#1c1917);}' +
      '@media (prefers-color-scheme: dark){' +
      '.abs-sync-status{background:rgba(74,122,98,0.18);border-color:var(--border-color,#3f3f46);color:var(--font-color,#f4f4f5);}' +
      '.abs-sync-status.is-error{background:rgba(180,35,24,0.22);border-color:rgba(248,113,113,0.45);color:#fca5a5;}' +
      '.abs-sync-status.is-warn{background:rgba(181,142,62,0.22);border-color:rgba(251,191,36,0.4);color:#fde68a;}' +
      '.abs-sync-log{background:rgba(0,0,0,0.25);border-color:var(--border-color,#3f3f46);color:var(--font-color,#e4e4e7);}' +
      '}';
    document.head.appendChild(style);
  }

  async function renderPlugin(container, api) {
    injectStyles();
    const client = createSyncClient(api);

    // Register headless sync action for /api/plugin-jobs + /plugins-run.
    // Result is kept strictly under CrossPoint's 192-byte JSON job limit.
    api.registerAction('sync', async (args) => {
      const saved = await client.loadJsonFile(client.CONFIG_PATH);
      if (!saved || !saved.server || !saved.username || !saved.password) {
        throw new Error('Audiobookshelf Sync is not configured. Save server, username, and password first.');
      }
      const res = await client.syncAll(saved, {
        forceRedownload: Boolean(args && args.force)
      });
      return {
        ok: res.ok,
        downloaded: res.downloaded,
        skipped: res.skipped,
        incompatible: res.incompatible,
        failed: res.failed
      };
    });

    container.innerHTML =
      '<h2>Audiobookshelf Sync</h2>' +
      '<div class="abs-sync-status" id="abs-status" role="status" aria-live="polite">Loading saved configuration…</div>' +
      '<div class="abs-sync-progress-wrap" id="abs-progress-wrap" hidden><div class="abs-sync-progress-bar" id="abs-progress-bar"></div></div>' +
      '<div class="setting-row"><label class="setting-name" for="abs-server">Server URL</label>' +
      '<span class="setting-control"><input type="text" id="abs-server" placeholder="https://abs.example.com" autocomplete="url"></span></div>' +
      '<div class="setting-row"><label class="setting-name" for="abs-user">Username</label>' +
      '<span class="setting-control"><input type="text" id="abs-user" autocomplete="username"></span></div>' +
      '<div class="setting-row"><label class="setting-name" for="abs-pass">Password</label>' +
      '<span class="setting-control"><input type="password" id="abs-pass" autocomplete="current-password"></span></div>' +
      '<div class="setting-row"><label class="setting-name" for="abs-dest">Destination folder on SD</label>' +
      '<span class="setting-control"><input type="text" id="abs-dest" value="/Audiobookshelf" placeholder="/Audiobookshelf"></span></div>' +
      '<div class="setting-row"><label class="setting-name" for="abs-folder-mode">Folder layout</label>' +
      '<span class="setting-control"><select id="abs-folder-mode">' +
      '<option value="flat">Flat (all ebooks in one folder)</option>' +
      '<option value="library">Subfolder per library</option>' +
      '<option value="author">Subfolder per author</option>' +
      '</select></span></div>' +
      '<div class="setting-row"><span class="setting-name">Include supplementary ebooks</span>' +
      '<span class="setting-control"><label class="toggle-switch"><input type="checkbox" id="abs-supp" checked><span class="toggle-slider"></span></label></span></div>' +
      '<div class="setting-row"><span class="setting-name">Force re-download existing files</span>' +
      '<span class="setting-control"><label class="toggle-switch"><input type="checkbox" id="abs-force"><span class="toggle-slider"></span></label></span></div>' +
      '<div class="setting-row" id="abs-libs-row" hidden><span class="setting-name">Book libraries to sync<br><small style="color:var(--muted-color,#706963)">Leave all unchecked to sync every book library</small></span>' +
      '<span class="setting-control"><div class="abs-sync-libs" id="abs-libs"></div></span></div>' +
      '<div class="abs-sync-actions">' +
      '<button type="button" class="btn-small btn-add" id="abs-sync-btn">Sync All Compatible Ebooks</button>' +
      '<button type="button" class="btn-small btn-danger" id="abs-cancel-btn" hidden>Cancel Sync</button>' +
      '<button type="button" class="btn-small" id="abs-test-btn">Test Login</button>' +
      '<button type="button" class="btn-small" id="abs-save-btn">Save Settings</button>' +
      '<button type="button" class="btn-small" id="abs-clear-btn" hidden>Clear Settings</button>' +
      '</div>' +
      '<pre class="abs-sync-log" id="abs-log" hidden></pre>' +
      '<p class="abs-sync-note">' +
      'Downloads all CrossPoint-compatible ebooks (.epub, .txt, .md, .xtc, .xtch) from your Audiobookshelf server directly to the SD card. ' +
      'Incompatible formats (such as PDF, MOBI, AZW3, CBR, CBZ) are skipped. ' +
      'Keep this browser page open while syncing. Credentials are stored in plain text in <code>config.json</code> on the SD card.' +
      '</p>';

    const q = (id) => container.querySelector('#' + id);
    const statusEl = q('abs-status');
    const progressWrap = q('abs-progress-wrap');
    const progressBar = q('abs-progress-bar');
    const logEl = q('abs-log');
    const syncBtn = q('abs-sync-btn');
    const cancelBtn = q('abs-cancel-btn');
    const testBtn = q('abs-test-btn');
    const saveBtn = q('abs-save-btn');
    const clearBtn = q('abs-clear-btn');
    const libsRow = q('abs-libs-row');
    const libsEl = q('abs-libs');

    let activeController = null;
    let cachedDefaultLibraryId = '';
    let selectedLibraryIds = [];

    function setStatus(text, tone) {
      statusEl.textContent = text;
      statusEl.classList.remove('is-error', 'is-warn');
      if (tone === 'error') statusEl.classList.add('is-error');
      else if (tone === 'warn') statusEl.classList.add('is-warn');
    }

    function appendLog(line) {
      logEl.hidden = false;
      logEl.textContent += (logEl.textContent ? '\n' : '') + line;
      logEl.scrollTop = logEl.scrollHeight;
    }

    function setBusy(busy) {
      syncBtn.disabled = busy;
      testBtn.disabled = busy;
      saveBtn.disabled = busy;
      clearBtn.disabled = busy;
      cancelBtn.hidden = !busy;
      if (!busy) activeController = null;
    }

    function renderLibraries(libraries, checkedIds) {
      libsEl.replaceChildren();
      if (!libraries.length) {
        libsRow.hidden = true;
        return;
      }
      const checkedSet = new Set(checkedIds || []);
      for (const lib of libraries) {
        const label = document.createElement('label');
        label.className = 'abs-sync-lib-opt';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = lib.id;
        cb.checked = checkedSet.has(lib.id);
        const span = document.createElement('span');
        span.textContent = lib.name;
        label.appendChild(cb);
        label.appendChild(span);
        libsEl.appendChild(label);
      }
      libsRow.hidden = false;
    }

    function readSelectedLibraryIds() {
      if (libsRow.hidden) return selectedLibraryIds;
      return Array.from(libsEl.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value);
    }

    function readFormConfig() {
      const server = normalizeServerUrl(q('abs-server').value);
      const username = q('abs-user').value.trim();
      const password = q('abs-pass').value;
      const dest_dir = normalizeDestDir(q('abs-dest').value);
      const folder_mode = q('abs-folder-mode').value;
      const include_supplementary = q('abs-supp').checked;
      const library_ids = readSelectedLibraryIds();

      if (!username) throw new Error('Username is required.');
      if (!password) throw new Error('Password is required.');

      return {
        server,
        username,
        password,
        dest_dir,
        folder_mode,
        include_supplementary,
        library_ids,
        default_library_id: library_ids[0] || cachedDefaultLibraryId || ''
      };
    }

    saveBtn.onclick = async () => {
      try {
        const cfg = readFormConfig();
        setStatus('Saving settings to SD card…');
        await client.saveJsonFile(client.CONFIG_PATH, cfg);
        selectedLibraryIds = cfg.library_ids;
        clearBtn.hidden = false;
        setStatus('Settings saved to SD card. Click Sync All Compatible Ebooks to start syncing.');
      } catch (e) {
        setStatus(e.message || 'Could not save settings.', 'error');
      }
    };

    testBtn.onclick = async () => {
      let cfg;
      try {
        cfg = readFormConfig();
      } catch (e) {
        setStatus(e.message, 'error');
        return;
      }
      setBusy(true);
      try {
        setStatus('Signing in to Audiobookshelf…');
        const auth = await client.login(cfg.server, cfg.username, cfg.password);
        await client.saveJsonFile(client.TOKEN_PATH, { token: auth.deviceToken });
        setStatus('Loading book libraries…');
        const libs = await client.listBookLibraries(cfg.server, auth, {
          username: cfg.username,
          password: cfg.password
        });
        if (libs.length) {
          cachedDefaultLibraryId = libs[0].id;
          cfg.default_library_id = cfg.library_ids[0] || cachedDefaultLibraryId;
          await client.saveJsonFile(client.CONFIG_PATH, cfg);
          clearBtn.hidden = false;
        }
        renderLibraries(libs, cfg.library_ids);
        if (libs.length === 0) {
          setStatus('Signed in as ' + (auth.username || cfg.username) + ', but no book libraries were found.', 'warn');
        } else {
          setStatus(
            'Signed in as ' +
              (auth.username || cfg.username) +
              '. Found ' +
              libs.length +
              ' book librar' +
              (libs.length === 1 ? 'y' : 'ies') +
              ' (' +
              libs.map((l) => l.name).join(', ') +
              '). Settings and token saved.'
          );
        }
      } catch (e) {
        setStatus(e.message || 'Sign-in test failed.', 'error');
      } finally {
        setBusy(false);
      }
    };

    syncBtn.onclick = async () => {
      let cfg;
      try {
        cfg = readFormConfig();
      } catch (e) {
        setStatus(e.message, 'error');
        return;
      }
      logEl.textContent = '';
      logEl.hidden = false;
      progressWrap.hidden = false;
      progressBar.style.width = '0%';
      activeController = new AbortController();
      setBusy(true);

      try {
        await client.saveJsonFile(client.CONFIG_PATH, cfg);
        clearBtn.hidden = false;
        const result = await client.syncAll(cfg, {
          forceRedownload: q('abs-force').checked,
          signal: activeController.signal,
          onStatus: (msg) => setStatus(msg),
          onLog: (line) => appendLog(line),
          onProgress: (done, total) => {
            if (total > 0) {
              const pct = Math.min(100, Math.round((done / total) * 100));
              progressBar.style.width = pct + '%';
            }
          }
        });
        if (result.cancelled) {
          setStatus(statusEl.textContent, 'warn');
        } else if (result.failed > 0) {
          setStatus(statusEl.textContent, 'warn');
        }
      } catch (e) {
        const msg = e && e.message ? e.message : 'Sync failed.';
        setStatus(msg, /cancelled/i.test(msg) ? 'warn' : 'error');
        appendLog('Stopped: ' + msg);
      } finally {
        setBusy(false);
      }
    };

    cancelBtn.onclick = () => {
      if (activeController) {
        activeController.abort();
        setStatus('Cancelling sync after the current step finishes…', 'warn');
      }
    };

    clearBtn.onclick = async () => {
      setBusy(true);
      try {
        await client.saveJsonFile(client.CONFIG_PATH, {});
        await client.saveJsonFile(client.TOKEN_PATH, {});
        q('abs-server').value = '';
        q('abs-user').value = '';
        q('abs-pass').value = '';
        q('abs-dest').value = DEFAULT_DEST_DIR;
        q('abs-folder-mode').value = 'flat';
        q('abs-supp').checked = true;
        q('abs-force').checked = false;
        selectedLibraryIds = [];
        cachedDefaultLibraryId = '';
        libsEl.replaceChildren();
        libsRow.hidden = true;
        clearBtn.hidden = true;
        progressWrap.hidden = true;
        logEl.hidden = true;
        logEl.textContent = '';
        setStatus('Saved settings and token cleared from SD card.');
      } catch (e) {
        setStatus('Could not clear settings: ' + e.message, 'error');
      } finally {
        setBusy(false);
      }
    };

    const existing = await client.loadJsonFile(client.CONFIG_PATH);
    if (existing && existing.server) {
      q('abs-server').value = existing.server || '';
      q('abs-user').value = existing.username || '';
      q('abs-pass').value = existing.password || '';
      q('abs-dest').value = existing.dest_dir || DEFAULT_DEST_DIR;
      q('abs-folder-mode').value = ['flat', 'library', 'author'].includes(existing.folder_mode)
        ? existing.folder_mode
        : 'flat';
      q('abs-supp').checked = existing.include_supplementary !== false;
      selectedLibraryIds = Array.isArray(existing.library_ids) ? existing.library_ids : [];
      cachedDefaultLibraryId = existing.default_library_id || '';
      clearBtn.hidden = false;
      setStatus('Configured for ' + existing.server + '. Click Sync All Compatible Ebooks to download new books.');
    } else {
      setStatus('Not configured yet. Enter your Audiobookshelf Server URL, Username, and Password below.');
    }
  }

  const exportsObj = {
    DEFAULT_DEST_DIR,
    PAGE_LIMIT,
    COMPATIBLE_EXTENSIONS,
    ABS_FILTER_EBOOK,
    ABS_FILTER_SUPPLEMENTARY,
    encodeBase64Utf8,
    normalizeServerUrl,
    normalizeDestDir,
    extractExtension,
    isCompatibleFormat,
    sanitizeFilenamePreservingExtension,
    sanitizeFolderSegment,
    buildBookFilename,
    allocateUniqueTargetPath,
    extractLoginTokens,
    extractPrimaryDownload,
    extractSupplementaryDownloads,
    formatIncompatibleSummary,
    formatBytes,
    describeHttpError,
    createSyncClient,
    renderPlugin
  };

  if (typeof CrossPoint !== 'undefined' && typeof CrossPoint.registerPlugin === 'function') {
    CrossPoint.registerPlugin(renderPlugin);
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exportsObj;
  } else if (root && typeof root === 'object') {
    root.__ABS_SYNC_EXPORTS__ = exportsObj;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
