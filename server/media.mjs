import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { extname, dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseAudioRange } from '../public/offline-range.js';
import { HttpError } from './playlists.mjs';

export const audioTypes = new Map([
  ['.mp3', 'audio/mpeg'], ['.m4a', 'audio/mp4'], ['.aac', 'audio/aac'],
  ['.mp4', 'audio/mp4'], ['.wav', 'audio/wav'], ['.flac', 'audio/flac'],
  ['.ogg', 'audio/ogg'], ['.oga', 'audio/ogg'], ['.opus', 'audio/ogg'], ['.webm', 'audio/webm'],
]);

const verifiedFiles = new Map();

function fileIdentity(info) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(':');
}

async function matchesDigest(handle, info, song) {
  const identity = fileIdentity(info);
  const proof = `${identity}:${song.contentDigest}`;
  if (verifiedFiles.get(song.storageKey) === proof) return true;
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) hash.update(chunk);
  if (hash.digest('hex') !== song.contentDigest ||
      fileIdentity(await handle.stat({ bigint: true })) !== identity) return false;
  if (verifiedFiles.size >= 1024) verifiedFiles.delete(verifiedFiles.keys().next().value);
  verifiedFiles.set(song.storageKey, proof);
  return true;
}

export async function sendAudio(req, res, audioDir, song, version) {
  if (!song || (version !== null && version !== song.contentDigest)) throw new HttpError(404, 'Audio not found.');
  const extension = extname(song.storageKey);
  const type = audioTypes.get(extension);
  if (!type || !/^[a-f0-9-]{36}\.[a-z0-9]+$/.test(song.storageKey)) throw new HttpError(404, 'Audio not found.');

  let handle;
  try {
    const root = await realpath(audioDir);
    const path = await realpath(join(root, song.storageKey));
    if (dirname(path) !== root || path !== join(root, song.storageKey)) throw new HttpError(404, 'Audio not found.');
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat({ bigint: true });
    const size = Number(info.size);
    if (!info.isFile() || !size || !Number.isSafeInteger(size) || !await matchesDigest(handle, info, song)) {
      throw new HttpError(404, 'Audio not found.');
    }

    const etag = `"${song.contentDigest}"`;
    const range = !req.headers['if-range'] || req.headers['if-range'] === etag ? req.headers.range : undefined;
    const bounds = parseAudioRange(range, size);
    res.setHeader('Accept-Ranges', 'bytes');
    if (bounds?.status === 416) {
      res.setHeader('Content-Range', `bytes */${size}`);
      res.setHeader('Content-Length', '0');
      res.writeHead(416).end();
      return;
    }
    res.setHeader('Content-Type', type);
    res.setHeader('Content-Length', bounds ? bounds.end - bounds.start + 1 : size);
    res.setHeader('ETag', etag);
    if (version !== null) res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
    if (bounds) res.setHeader('Content-Range', `bytes ${bounds.start}-${bounds.end}/${size}`);
    res.writeHead(bounds ? 206 : 200);
    if (req.method === 'HEAD') res.end();
    else await pipeline(handle.createReadStream({ start: bounds?.start ?? 0, end: bounds?.end ?? size - 1, autoClose: false }), res);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes(error.code)) {
      throw new HttpError(404, 'Audio not found.');
    }
    throw error;
  } finally {
    await handle?.close();
  }
}
