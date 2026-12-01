import { publicSong, transaction } from './database.mjs';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function nameFrom(body) {
  const name = typeof body?.name === 'string' && body.name.trim();
  if (!name) throw new HttpError(400, 'A playlist name is required.');
  return name;
}

function playlistFor(db, id) {
  const playlist = db.prepare('SELECT id, name, revision FROM Playlist WHERE id = ?').get(id);
  if (!playlist) throw new HttpError(404, 'Playlist not found.');
  return playlist;
}

function entryRows(db, id) {
  return db.prepare(`
    SELECT PlaylistTrack.id AS entryID, PlaylistTrack.position, Song.*
    FROM PlaylistTrack JOIN Song ON Song.id = PlaylistTrack.songID
    WHERE PlaylistTrack.playlistID = ? ORDER BY PlaylistTrack.position
  `).all(id);
}

function reorder(db, playlist, body) {
  const { revision, playlistTrackIDs } = body ?? {};
  if (!Number.isSafeInteger(revision) || revision < 0) throw new HttpError(400, 'Invalid playlist revision.');
  if (revision !== playlist.revision) throw new HttpError(409, 'Playlist changed. Reload it before reordering.');
  const entries = entryRows(db, playlist.id);
  const present = new Set(entries.map((entry) => entry.entryID));
  if (!Array.isArray(playlistTrackIDs) || playlistTrackIDs.length !== entries.length ||
      !playlistTrackIDs.every((id) => present.delete(id))) {
    throw new HttpError(400, 'Supply the full ordered list of playlist entry IDs.');
  }
  const orderChanged = entries.some((entry, index) => entry.entryID !== playlistTrackIDs[index]);
  if (!orderChanged && entries.every((entry, index) => entry.position === index)) return playlist.revision;

  const offset = Math.max(entries.at(-1).position + 1, entries.length);
  db.prepare('UPDATE PlaylistTrack SET position = position + ? WHERE playlistID = ?').run(offset, playlist.id);
  const move = db.prepare('UPDATE PlaylistTrack SET position = ? WHERE playlistID = ? AND id = ?');
  playlistTrackIDs.forEach((id, index) => move.run(index, playlist.id, id));
  return orderChanged ? revise(db, playlist.id) : playlist.revision;
}

function revise(db, id) {
  return db.prepare('UPDATE Playlist SET revision = revision + 1 WHERE id = ? RETURNING revision').get(id).revision;
}

export function playlistResponse(db, method, id, subroute, body) {
  if (!id && method === 'GET') return [200, db.prepare('SELECT id, name FROM Playlist ORDER BY id').all()];
  if (!id && method === 'POST') {
    const created = db.prepare('INSERT INTO Playlist(name) VALUES (?) RETURNING id, name, revision').get(nameFrom(body));
    return [201, created];
  }
  if (id && !subroute && method === 'GET') {
    return transaction(db, () => {
      const playlist = playlistFor(db, id);
      const entries = entryRows(db, id).map((row) => ({ id: row.entryID, songID: row.id, song: publicSong(row) }));
      return [200, { ...playlist, entries }];
    }, 'BEGIN');
  }
  if (id && !subroute && method === 'PATCH') {
    const updated = db.prepare('UPDATE Playlist SET name = ? WHERE id = ? RETURNING id, name, revision').get(nameFrom(body), id);
    if (!updated) throw new HttpError(404, 'Playlist not found.');
    return [200, updated];
  }
  if (id && !subroute && method === 'DELETE') {
    if (!db.prepare('DELETE FROM Playlist WHERE id = ?').run(id).changes) throw new HttpError(404, 'Playlist not found.');
    return [204];
  }

  const [, entry] = subroute?.split('/') ?? [];
  if (subroute === 'tracks' && method === 'POST') {
    return transaction(db, () => {
      playlistFor(db, id);
      const songID = body?.songID;
      if (!Number.isSafeInteger(songID) || songID < 1) throw new HttpError(400, 'Invalid song ID.');
      if (!db.prepare('SELECT id FROM Song WHERE id = ?').get(songID)) throw new HttpError(404, 'Song not found.');
      const result = db.prepare(`
        INSERT INTO PlaylistTrack(playlistID, songID, position)
        SELECT ?, ?, COALESCE(MAX(position), -1) + 1 FROM PlaylistTrack WHERE playlistID = ?
        RETURNING id
      `).get(id, songID, id);
      return [201, { ...result, songID, revision: revise(db, id) }];
    });
  }
  if (entry === 'order' && method === 'PUT') {
    return transaction(db, () => [200, { revision: reorder(db, playlistFor(db, id), body) }]);
  }
  if (entry && entry !== 'order' && method === 'DELETE') {
    return transaction(db, () => {
      playlistFor(db, id);
      if (!db.prepare('DELETE FROM PlaylistTrack WHERE playlistID = ? AND id = ?').run(id, entry).changes) {
        throw new HttpError(404, 'Playlist entry not found.');
      }
      revise(db, id);
      return [204];
    });
  }

  throw new HttpError(405, 'Method not allowed.');
}
