import { cachedAudio } from './offline-range.js';
import {
  cleanupMedia, exclusiveMedia, markUnavailable, mediaCache, read, verifiedBody,
} from './offline-store.js';

const shellCache = 'audio-shell-v1';
const shell = [
  '/', '/index.html', '/styles.css', '/app.js', '/playback.js',
  '/offline.js', '/offline-store.js', '/offline-range.js',
  '/manifest.webmanifest', '/icon-192.png', '/icon-512.png',
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(shellCache).then(cache => cache.addAll(shell)));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('audio-shell-') && name !== shellCache) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

async function serveDownload(request, songId) {
  return exclusiveMedia(async () => {
    const record = await read('downloads', songId);
    if (!record || new URL(record.url, self.location.origin).href !== request.url) return null;

    const cache = await caches.open(mediaCache);
    const response = await cache.match(record.url);
    const blob = await verifiedBody(response, record);
    if (blob) return cachedAudio(request, response, blob);

    await markUnavailable(record);
    await cleanupMedia(cache, record.url).catch(() => {});
    for (const client of await self.clients.matchAll()) {
      client.postMessage({ type: 'audio-download-unavailable', songId });
    }
    return null;
  });
}

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !['GET', 'HEAD'].includes(request.method)) return;

  const audio = /^\/v1\/songs\/([^/]+)\/audio$/.exec(url.pathname);
  if (audio && url.searchParams.has('v')) {
    event.respondWith((async () => {
      const response = await serveDownload(request, decodeURIComponent(audio[1])).catch(() => null);
      return response ?? fetch(request);
    })());
    return;
  }

  if (request.method === 'GET' && shell.includes(url.pathname)) {
    event.respondWith(fetch(request).catch(async () => {
      const cache = await caches.open(shellCache);
      return await cache.match(url.pathname) ?? Response.error();
    }));
  }
});
