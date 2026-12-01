import {
  cleanupMedia, exclusiveMedia, markUnavailable, mediaCache, read, readAll, transact, verifiedBody,
} from './offline-store.js';

function supported() {
  return Boolean(navigator.serviceWorker && navigator.locks && globalThis.caches && globalThis.indexedDB);
}

export async function initOffline() {
  if (!supported()) return false;
  try {
    await navigator.serviceWorker.register('/sw.js', { type: 'module', updateViaCache: 'none' });
  } catch (error) {
    if (!navigator.serviceWorker.controller) throw error;
  }
  await exclusiveMedia(async () => {
    const cache = await caches.open(mediaCache);
    const registered = new Set((await readAll('downloads')).map(({ url }) => new URL(url, location.origin).href));
    for (const url of await readAll('cleanup')) {
      if (!registered.has(new URL(url, location.origin).href)) {
        await cleanupMedia(cache, url).catch(() => {});
      }
    }
    for (const request of await cache.keys()) {
      if (!registered.has(request.url)) await cache.delete(request);
    }
  });
  return true;
}

async function collectDownloads(cache) {
  const ready = new Map();
  for (const record of await readAll('downloads')) {
    const response = await cache.match(record.url);
    if (await verifiedBody(response, record)) {
      ready.set(record.song.id, record);
    } else {
      await markUnavailable(record);
      await cleanupMedia(cache, record.url).catch(() => {});
    }
  }
  return ready;
}

export async function listDownloads() {
  if (!supported()) return new Map();
  return exclusiveMedia(async () => collectDownloads(await caches.open(mediaCache)));
}

export async function refreshDownloads(songs) {
  if (!supported()) return new Map();
  const byId = new Map(songs.map(song => [String(song.id), song]));
  return exclusiveMedia(async () => {
    const cache = await caches.open(mediaCache);
    const outdated = [];
    await transact(['downloads', 'cleanup', 'catalog'], 'readwrite', ({ downloads, cleanup, catalog }) => {
      catalog.put(Array.from(byId, ([id, song]) => [id, song.audioUrl]), 'versions');
      const request = downloads.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value;
        const song = byId.get(record.songId);
        if (song?.audioUrl === record.url) cursor.update({ ...record, song });
        else {
          cursor.delete();
          cleanup.put(record.url, record.url);
          outdated.push(record.url);
        }
        cursor.continue();
      };
    });

    for (const url of outdated) await cleanupMedia(cache, url).catch(() => {});
    return collectDownloads(cache);
  });
}

export async function downloadSong(song) {
  if (!supported()) throw new Error('Downloads are unavailable in this browser.');
  const songId = String(song.id);
  const url = new URL(song.audioUrl, location.origin);
  if (url.origin !== location.origin || url.pathname !== `/v1/songs/${encodeURIComponent(songId)}/audio` ||
      !url.searchParams.get('v')) {
    throw new Error('This song has no downloadable audio version.');
  }
  const response = await fetch(url, { cache: 'no-store', redirect: 'error' });
  if (response.status !== 200 || response.headers.has('Content-Range') ||
      !['', 'identity'].includes(response.headers.get('Content-Encoding') ?? '')) {
    throw new Error('The server did not send a complete audio file.');
  }

  const length = response.headers.get('Content-Length');
  const blob = await response.blob();
  if (!blob.size || (length !== null && (!/^\d+$/.test(length) || Number(length) !== blob.size))) {
    throw new Error('The audio file was incomplete.');
  }

  return exclusiveMedia(async () => {
    const versions = await read('catalog', 'versions');
    if (versions && new Map(versions).get(songId) !== song.audioUrl) {
      throw new Error('The song changed during the download. Refresh and download it again.');
    }

    const record = { songId, url: song.audioUrl, song, bytes: blob.size };
    const cache = await caches.open(mediaCache);
    const existing = await read('downloads', songId);
    await cache.put(record.url, new Response(blob, { headers: response.headers }));
    try {
      await transact(['downloads', 'cleanup'], 'readwrite', ({ downloads, cleanup }) => {
        downloads.put(record, songId);
        cleanup.delete(record.url);
        if (existing && existing.url !== record.url) cleanup.put(existing.url, existing.url);
      });
    } catch (error) {
      if (existing?.url !== record.url) await cache.delete(record.url).catch(() => {});
      throw error;
    }
    if (existing && existing.url !== record.url) await cleanupMedia(cache, existing.url).catch(() => {});
    return record;
  });
}

export async function removeDownload(songId) {
  if (!supported()) return;
  await exclusiveMedia(async () => {
    const record = await read('downloads', String(songId));
    if (!record) return;
    await markUnavailable(record);
    await cleanupMedia(await caches.open(mediaCache), record.url);
  });
}

export function requestPersistence() {
  return navigator.storage?.persist?.() ?? Promise.resolve(null);
}

const playlistKey = id => `detail:${id}`;

export async function savePlaylistList(list) {
  if (!globalThis.indexedDB) return;
  const byKey = new Map(list.map(playlist => [playlistKey(playlist.id), playlist]));
  await transact(['playlists'], 'readwrite', ({ playlists }) => {
    const request = playlists.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      if (cursor.key !== 'list') {
        const current = byKey.get(cursor.key);
        if (current) cursor.update({ ...cursor.value, name: current.name });
        else cursor.delete();
      }
      cursor.continue();
    };
    playlists.put(list, 'list');
  });
}

export async function savePlaylistDetail(detail) {
  if (!globalThis.indexedDB) return;
  await transact(['playlists'], 'readwrite', ({ playlists }) => {
    const key = playlistKey(detail.id);
    const existing = playlists.get(key);
    existing.onsuccess = () => {
      if (existing.result && existing.result.revision > detail.revision) return;
      playlists.put(detail, key);
    };
  });
}

export async function loadPlaylistList() {
  return globalThis.indexedDB ? (await read('playlists', 'list')) ?? [] : [];
}

export async function loadPlaylistDetail(id) {
  return globalThis.indexedDB ? (await read('playlists', playlistKey(id))) ?? null : null;
}
