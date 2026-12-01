import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { audioDir, openDatabase, publicSong, transaction } from './database.mjs';
import { audioTypes } from './media.mjs';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    title: { type: 'string' },
    artist: { type: 'string' },
    album: { type: 'string' },
    replace: { type: 'string' },
  },
});

const [source] = positionals;
const title = values.title?.trim();
const artist = values.artist?.trim();
const album = values.album?.trim() || null;
const replacement = values.replace === undefined ? null : Number(values.replace);
const extension = source && extname(source).toLowerCase();
if (positionals.length !== 1 || !title || !artist || !audioTypes.has(extension) ||
    (replacement !== null && (!Number.isSafeInteger(replacement) || replacement < 1))) {
  console.error('Usage: node server/import.mjs FILE --title TITLE --artist ARTIST [--album ALBUM] [--replace SONG_ID]');
  process.exit(1);
}

const db = openDatabase();
const storageKey = randomUUID() + extension;
const destination = join(audioDir, storageKey);
let published = false;
try {
  const hash = createHash('sha256');
  let length = 0;
  const digest = new Transform({
    transform(chunk, encoding, callback) {
      hash.update(chunk);
      length += chunk.length;
      callback(null, chunk);
    },
  });

  await pipeline(createReadStream(source), digest, createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
  if (length === 0) throw new Error('The source file is empty.');
  await chmod(destination, 0o400);
  const contentDigest = hash.digest('hex');
  let song;
  let oldKey;
  if (replacement === null) {
    song = db.prepare(
      'INSERT INTO Song(title, artist, album, storageKey, contentDigest) VALUES (?, ?, ?, ?, ?) RETURNING *',
    ).get(title, artist, album, storageKey, contentDigest);
  } else {
    song = transaction(db, () => {
      const previous = db.prepare('SELECT storageKey FROM Song WHERE id = ?').get(replacement);
      if (!previous) throw new Error('Song to replace does not exist.');
      oldKey = previous.storageKey;
      return db.prepare(
        'UPDATE Song SET title = ?, artist = ?, album = ?, storageKey = ?, contentDigest = ? WHERE id = ? RETURNING *',
      ).get(title, artist, album, storageKey, contentDigest, replacement);
    });
  }
  published = true;
  if (oldKey && /^[a-f0-9-]{36}\.[a-z0-9]+$/.test(oldKey)) {
    try {
      await rm(join(audioDir, oldKey), { force: true });
    } catch (error) {
      console.error('The replacement was published, but the retired media file could not be removed.', error.message);
    }
  }
  console.log(JSON.stringify(publicSong(song)));
} finally {
  db.close();
  if (!published) await rm(destination, { force: true });
}
