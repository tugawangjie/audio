import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

test('import, streaming and playlist contracts through HTTP', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'audio-test-'));
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = `http://127.0.0.1:${port}`;
  const env = { ...process.env, AUDIO_DATA_DIR: dir, AUDIO_PORT: String(port), AUDIO_ORIGIN: origin };
  const fixture = join(dir, 'fixture.wav');
  const original = Buffer.from('0123456789');
  const replacement = Buffer.from('abcdefghij');
  async function importBytes(bytes, ...options) {
    await writeFile(fixture, bytes);
    execFileSync(process.execPath, ['server/import.mjs', fixture, '--title', 'Track', '--artist', 'Artist', ...options], { env });
  }
  await importBytes(original);
  let server;
  let stopped;
  async function stopServer() {
    if (!server) return;
    server.kill();
    await stopped;
    server = undefined;
  }
  t.after(async () => {
    await stopServer();
    await rm(dir, { recursive: true, force: true });
  });

  const get = (path, headers) => fetch(origin + path, { headers });
  const write = (method, path, body, headers = { Origin: origin }) => fetch(origin + path, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function startServer() {
    server = spawn(process.execPath, ['server/index.mjs'], { env, stdio: ['ignore', 'ignore', 'inherit'] });
    stopped = once(server, 'exit');
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = await get('/v1/songs').catch(() => null);
      if (response?.ok) return response.json();
      await setTimeout(20);
    }
    assert.fail('Server did not become ready.');
  }

  const [song] = await startServer();
  assert.equal(song?.title, 'Track');
  const full = await get(song.audioUrl);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.match(full.headers.get('etag'), /^".+"$/);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), original);
  for (const [range, start, end] of [['bytes=2-4', 2, 4], ['bytes=-3', 7, 9], ['bytes=8-', 8, 9]]) {
    const partial = await get(song.audioUrl, { Range: range });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('content-range'), `bytes ${start}-${end}/10`);
    assert.equal(partial.headers.get('content-length'), String(end - start + 1));
    assert.equal(partial.headers.get('etag'), full.headers.get('etag'));
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), original.subarray(start, end + 1));
  }
  const invalid = await get(song.audioUrl, { Range: 'bytes=10-' });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */10');
  assert.equal((await get(song.audioUrl, { Range: 'bytes=0-1,4-5' })).status, 200);

  await importBytes(replacement, '--replace', String(song.id));
  const updated = await (await get(`/v1/songs/${song.id}`)).json();
  assert.notEqual(updated.audioUrl, song.audioUrl);
  assert.equal((await get(song.audioUrl)).status, 404);
  assert.deepEqual(Buffer.from(await (await get(updated.audioUrl)).arrayBuffer()), replacement);

  const list = '/v1/playlists';
  const name = { name: ' Road ' };
  assert.equal((await write('POST', list, name, {})).status, 403);
  assert.equal((await write('POST', list, name, { Origin: origin, 'Sec-Fetch-Site': 'same-site' })).status, 403);
  assert.equal((await write('POST', list, name, { Origin: 'https://elsewhere.invalid', 'Sec-Fetch-Site': 'same-origin' })).status, 403);
  assert.equal((await write('POST', list, name, { Origin: origin, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await write('POST', list, { name: '  ' })).status, 400);
  const created = await write('POST', list, name, { 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(created.status, 201);
  const playlist = await created.json();
  assert.equal(playlist.name, 'Road');
  const path = `${list}/${playlist.id}`;
  const entries = `${path}/tracks`;
  assert.equal((await write('POST', entries, { songID: song.id + 100 })).status, 404);
  const appends = await Promise.all([1, 2].map(() => write('POST', entries, { songID: song.id })));
  assert.ok(appends.every(response => response.ok));
  const detail = await (await get(path)).json();
  const [first, second] = detail.entries;
  assert.notEqual(first.id, second.id);
  assert.equal(first.songID, second.songID);
  const order = { revision: detail.revision, playlistTrackIDs: [second.id, first.id] };
  assert.ok((await write('PUT', `${entries}/order`, order)).ok);
  assert.equal((await write('PUT', `${entries}/order`, order)).status, 409);
  assert.deepEqual((await (await get(path)).json()).entries.map(entry => entry.id), order.playlistTrackIDs);
  const writer = new DatabaseSync(join(dir, 'library.sqlite'));
  try {
    writer.exec('BEGIN IMMEDIATE');
    const queued = write('POST', entries, { songID: song.id });
    await setTimeout(150);
    writer.exec('COMMIT');
    assert.ok((await queued).ok);

    writer.exec('BEGIN IMMEDIATE');
    const busy = await write('POST', entries, { songID: song.id });
    assert.equal(busy.status, 503);
    assert.ok(busy.headers.has('retry-after'));
    writer.exec('ROLLBACK');
    const afterContention = await (await get(path)).json();
    assert.equal(afterContention.entries.length, 3);
  } finally {
    writer.close();
  }
  const savedPlaylist = await (await get(path)).json();
  await stopServer();
  assert.deepEqual(await startServer(), [updated]);
  assert.deepEqual(await (await get(list)).json(), [{ id: playlist.id, name: 'Road' }]);
  assert.deepEqual(await (await get(path)).json(), savedPlaylist);

  assert.equal((await write('DELETE', path, undefined, {})).status, 403);
  assert.ok((await write('DELETE', path)).ok);
  assert.equal((await get(path)).status, 404);
  assert.equal((await get(`/v1/songs/${song.id}`)).status, 200);
});
