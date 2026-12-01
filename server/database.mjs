import { mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const dataDir = resolve(process.env.AUDIO_DATA_DIR ?? 'data');
export const audioDir = join(dataDir, 'audio');

export function openDatabase() {
  mkdirSync(audioDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dataDir, 'library.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') {
      throw new Error('The library database requires WAL mode.');
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS Song (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        artist TEXT NOT NULL,
        album TEXT,
        storageKey TEXT NOT NULL UNIQUE,
        contentDigest TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS Playlist (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS PlaylistTrack (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        playlistID INTEGER NOT NULL REFERENCES Playlist(id) ON DELETE CASCADE,
        songID INTEGER NOT NULL REFERENCES Song(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        UNIQUE (playlistID, position)
      );
      CREATE INDEX IF NOT EXISTS PlaylistTrack_songID ON PlaylistTrack(songID);
      CREATE TRIGGER IF NOT EXISTS revise_playlists_before_song_delete
      BEFORE DELETE ON Song BEGIN
        UPDATE Playlist SET revision = revision + 1 WHERE id IN (
          SELECT playlistID FROM PlaylistTrack WHERE songID = OLD.id
        );
      END;
    `);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function transaction(db, operation, begin = 'BEGIN IMMEDIATE') {
  db.exec(begin);
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function publicSong({ id, title, artist, album, contentDigest }) {
  return { id, title, artist, album, audioUrl: `/v1/songs/${id}/audio?v=${contentDigest}` };
}
