import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { audioDir, openDatabase, publicSong } from './database.mjs';
import { sendAudio } from './media.mjs';
import { HttpError, playlistResponse } from './playlists.mjs';

const port = Number(process.env.AUDIO_PORT ?? '3000');
const origin = process.env.AUDIO_ORIGIN ?? `http://127.0.0.1:${port}`;
const originURL = new URL(origin);
if (originURL.origin !== origin ||
    (originURL.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(originURL.hostname))) {
  throw new Error('AUDIO_ORIGIN must be an exact HTTPS origin or an HTTP loopback origin for development.');
}

const db = openDatabase();
const songFor = db.prepare('SELECT * FROM Song WHERE id = ?');
const catalog = db.prepare('SELECT * FROM Song ORDER BY id ASC');
const staticRoot = new URL('../public/', import.meta.url);
const fileTypes = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'], ['.mjs', 'text/javascript; charset=utf-8'],
  ['.png', 'image/png'], ['.webmanifest', 'application/manifest+json'],
  ['.ico', 'image/x-icon'], ['.svg', 'image/svg+xml'],
]);
const jsonMethods = new Set(['POST', 'PATCH', 'PUT']);
const bodyLimit = 256 * 1024;

function sendJSON(res, status, body) {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  const bytes = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': bytes.length,
  }).end(bytes);
}

async function readWriteRequest(req) {
  const requestOrigin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if ((site !== undefined && site !== 'same-origin') ||
      (requestOrigin !== undefined && requestOrigin !== origin) ||
      (site === undefined && requestOrigin !== origin)) {
    throw new HttpError(403, 'Same-origin requests only.');
  }
  if (!jsonMethods.has(req.method)) return;
  const mediaType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (mediaType !== 'application/json') throw new HttpError(415, 'Use application/json.');
  if (Number(req.headers['content-length']) > bodyLimit) throw new HttpError(413, 'Request body is too large.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > bodyLimit) throw new HttpError(413, 'Request body is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
  const filename = pathname === '/' ? 'index.html' : pathname.slice(1);
  const type = fileTypes.get(extname(filename));
  if (!type || !/^[a-z0-9_-]+\.[a-z0-9]+$/i.test(filename)) throw new HttpError(404, 'Page not found.');
  let bytes;
  try {
    bytes = await readFile(new URL(filename, staticRoot));
  } catch (error) {
    if (error.code === 'ENOENT') throw new HttpError(404, 'Page not found.');
    throw error;
  }
  res.writeHead(200, {
    'Cache-Control': 'no-cache',
    'Content-Type': type,
    'Content-Length': bytes.length,
  }).end(req.method === 'HEAD' ? undefined : bytes);
}

function numericID(value) {
  if (!value) return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id)) throw new HttpError(404, 'Resource not found.');
  return id;
}

const server = createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  try {
    const url = new URL(req.url, origin);
    const { pathname } = url;
    const isRead = req.method === 'GET' || req.method === 'HEAD';
    if (!isRead && req.method !== 'OPTIONS') {
      const body = await readWriteRequest(req);
      const route = /^\/v1\/playlists(?:\/([1-9]\d*)(?:\/(tracks(?:\/(?:order|[1-9]\d*))?))?)?$/.exec(pathname);
      if (!route) throw new HttpError(404, 'Resource not found.');
      return sendJSON(res, ...playlistResponse(db, req.method, numericID(route[1]), route[2], body));
    }
    if (req.method === 'OPTIONS') throw new HttpError(405, 'Method not allowed.');

    const song = /^\/v1\/songs(?:\/([1-9]\d*)(\/audio)?)?$/.exec(pathname);
    if (song) {
      const id = numericID(song[1]);
      const row = id && songFor.get(id);
      if (song[2]) return await sendAudio(req, res, audioDir, row, url.searchParams.get('v'));
      if (id && !row) throw new HttpError(404, 'Song not found.');
      return sendJSON(res, 200, id ? publicSong(row) : catalog.all().map(publicSong));
    }

    const playlist = /^\/v1\/playlists(?:\/([1-9]\d*))?$/.exec(pathname);
    if (playlist) return sendJSON(res, ...playlistResponse(db, 'GET', numericID(playlist[1])));
    return await serveStatic(req, res, pathname);
  } catch (error) {
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    req.resume();
    if (error instanceof HttpError) return sendJSON(res, error.status, { error: error.message });
    if (error.code === 'ERR_SQLITE_ERROR') {
      const primary = error.errcode & 0xff;
      if (primary === 5 || primary === 6) {
        res.setHeader('Retry-After', '1');
        return sendJSON(res, 503, { error: 'The library is busy. Try again.' });
      }
      if (error.errcode === 787) return sendJSON(res, 404, { error: 'Referenced resource not found.' });
    }
    console.error(error);
    sendJSON(res, 500, { error: 'Unexpected server error.' });
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`Audio server listening on 127.0.0.1:${server.address().port} for origin ${origin}`);
});
