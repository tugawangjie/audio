import {createPlayback} from './playback.js';
import {
  initOffline, refreshDownloads, listDownloads, downloadSong, removeDownload,
  savePlaylistList, savePlaylistDetail, loadPlaylistList, loadPlaylistDetail, requestPersistence,
} from './offline.js';

const $ = id => document.getElementById(id);
const state = {
  catalog: [], downloads: new Map(), playlists: [], detail: null, openId: null,
  online: navigator.onLine, ready: false, changing: false, downloading: new Set(), refresh: 0,
};
let detailRequest = 0;
const warmEnabled = new URLSearchParams(location.search).get('warm') !== '0';
const audio = $('audio');
const search = $('search');

function element(tag, content, className) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function button(label, action, {description, disabled = false, className} = {}) {
  const node = element('button', label, className);
  node.type = 'button';
  node.disabled = disabled;
  if (description) node.setAttribute('aria-label', description);
  node.addEventListener('click', action);
  return node;
}

function notice(message = '') {
  $('notice').textContent = message;
  $('notice').hidden = !message;
}

async function api(path, method = 'GET', body) {
  const response = await fetch('/v1' + path, {
    method,
    cache: 'no-store',
    headers: body === undefined ? undefined : {'Content-Type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    const error = new Error(`Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  const content = await response.text();
  return content ? JSON.parse(content) : null;
}

function verified(song) {
  return state.downloads.get(song.id)?.url === song.audioUrl;
}

function available(song) {
  return state.online || verified(song);
}

function songs() {
  return state.online
    ? state.catalog
    : Array.from(state.downloads.values(), ({song}) => song).sort((a, b) => a.id - b.id);
}

function time(seconds) {
  if (!Number.isFinite(seconds)) return '0:00';
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

const playback = createPlayback(audio, {
  songs,
  available,
  warming: song => state.online && warmEnabled && !verified(song),
  update({song, failure, interrupted, message}) {
    $('now-playing').textContent = song ? `${song.title} · ${song.artist}` : 'Nothing playing';
    $('playback-message').textContent = message;
    $('playback-message').hidden = !message;
    $('elapsed').textContent = time(audio.currentTime);
    $('duration').textContent = time(audio.duration);
    $('seek').disabled = !song || !Number.isFinite(audio.duration) || audio.duration <= 0;
    $('seek').max = $('seek').disabled ? 0 : audio.duration;
    $('seek').value = audio.currentTime;
    $('play').textContent = interrupted ? 'Resume' : audio.paused ? 'Play' : 'Pause';
    $('play').disabled = !state.ready || (!song && !songs().length);
    $('previous').disabled = !song;
    $('next').disabled = !song;
    $('retry').hidden = !failure;
  },
  failed(song) {
    refreshReady().catch(() => {});
    if (!state.online && !verified(song)) notice('This download is unavailable. Reconnect to download it again.');
  },
});

$('play').addEventListener('click', () => audio.paused ? playback.resume() : playback.pause());
$('next').addEventListener('click', playback.next);
$('previous').addEventListener('click', playback.previous);
$('retry').addEventListener('click', playback.retry);
$('seek').addEventListener('input', event => playback.seek(Number(event.target.value)));

function renderSongs() {
  const query = search.value.toLowerCase();
  const entries = songs().filter(song =>
    [song.title, song.artist, song.album].some(term => term?.toLowerCase().includes(query))
  );
  $('song-count').textContent = !state.ready ? 'Loading songs…' :
    entries.length ? `${entries.length} ${entries.length === 1 ? 'song' : 'songs'}` :
    query ? 'No matching songs.' : state.online ? 'The library is empty.' : 'No downloads available.';
  $('song-list').replaceChildren(...entries.map((song, index) => trackRow(song, () => playback.select(entries, index), {
    catalog: true,
  })));
}

function trackRow(song, play, {catalog = false, actions = []} = {}) {
  const item = element('li', undefined, 'track');
  const title = button(song.title, play, {className: 'track-title', disabled: !state.ready});
  const details = [song.artist, song.album, verified(song) ? 'Downloaded' : ''].filter(Boolean);
  title.append(element('span', details.join(' · ')));
  item.append(title);
  const controls = element('div', undefined, 'item-actions');
  if (catalog && state.online) {
    controls.append(button('Add', () => showAdd(song), {
      description: `Add ${song.title} to a playlist`,
      disabled: !state.playlists.length || state.changing,
    }));
  }
  if (catalog && (state.online || verified(song))) {
    const downloading = state.downloading.has(song.id);
    controls.append(button(downloading ? 'Working…' : verified(song) ? 'Remove download' : 'Download', () => changeDownload(song), {
      description: downloading ? undefined : `${verified(song) ? 'Remove download of' : 'Download'} ${song.title}`,
      disabled: downloading,
    }));
  }
  controls.append(...actions);
  if (controls.childElementCount) item.append(controls);
  return item;
}

async function refreshReady() {
  state.downloads = await listDownloads();
  render();
}

async function changeDownload(song) {
  if (state.downloading.has(song.id)) return;
  state.downloading.add(song.id);
  renderSongs();
  notice();
  try {
    if (verified(song)) {
      await removeDownload(song.id);
    } else {
      const persistence = requestPersistence().catch(() => false);
      await downloadSong(song);
      const granted = await persistence;
      notice(granted ? 'Download ready. Persistent storage granted.' :
        'Download ready. Persistent storage is unavailable or was declined.');
    }
    await refreshReady();
  } catch {
    notice(`Could not update the download for ${song.title}. Try again when online.`);
  } finally {
    state.downloading.delete(song.id);
    renderSongs();
  }
}

function playlistPath(id) {
  return `/playlists/${id}`;
}

async function loadDetail(id) {
  const online = state.online;
  const detail = online ? await api(playlistPath(id)) : await loadPlaylistDetail(id);
  if (online) await savePlaylistDetail(detail).catch(() => {});
  return detail;
}

async function openPlaylist(id) {
  const request = ++detailRequest;
  state.openId = id;
  state.detail = null;
  notice();
  renderPlaylists();
  try {
    const detail = await loadDetail(id);
    if (request === detailRequest) state.detail = detail;
  } catch {
    if (request === detailRequest) notice('Could not open this playlist.');
  }
  renderPlaylists();
}

function renderPlaylists() {
  $('create-playlist').hidden = !state.online;
  $('create-playlist').querySelector('button').disabled = state.changing;
  $('playlist-list').replaceChildren(...state.playlists.map(playlist => {
    const item = element('li', undefined, 'playlist-link');
    const open = button(playlist.name, () => openPlaylist(playlist.id));
    open.setAttribute('aria-pressed', String(playlist.id === state.openId));
    item.append(open);
    return item;
  }));
  const region = $('playlist-detail');
  region.replaceChildren();
  if (state.openId === null) return;
  if (!state.detail) {
    if (!state.online) region.append(element('p', 'This playlist is unavailable offline.'));
    return;
  }
  const {id, name, revision, entries} = state.detail;
  const visible = state.online ? entries : entries.flatMap(entry => {
    const download = state.downloads.get(entry.song.id);
    return download ? [{...entry, song: download.song}] : [];
  });
  const queue = visible.map(entry => entry.song);
  const path = playlistPath(id);
  region.append(element('h2', name));
  if (state.online) {
    const form = element('form');
    const label = element('label', 'Playlist name');
    label.htmlFor = 'rename-playlist';
    const field = element('input');
    field.id = label.htmlFor;
    field.required = true;
    field.value = name;
    const submit = element('button', 'Rename');
    submit.disabled = state.changing;
    const row = element('div', undefined, 'row');
    row.append(field, submit);
    form.append(label, row);
    form.addEventListener('submit', event => {
      event.preventDefault();
      mutate(() => api(path, 'PATCH', {name: field.value}), id);
    });
    region.append(form);
  }
  const controls = element('div', undefined, 'row');
  controls.append(button('Play playlist', () => playback.select(queue, 0), {disabled: !state.ready || !queue.length}));
  if (state.online) {
    controls.append(button('Delete', () => {
      if (confirm(`Delete “${name}”?`)) mutate(() => api(path, 'DELETE'), null, {deletedId: id});
    }, {description: `Delete playlist ${name}`, disabled: state.changing}));
  }
  region.append(controls);
  const list = element('ul');
  if (!queue.length) region.append(element('p', state.online ? 'This playlist is empty.' : 'This playlist has no available downloads.'));
  list.append(...visible.map((entry, index) => {
    const actions = [];
    if (state.online) {
      for (const [label, delta] of [['Move up', -1], ['Move down', 1]]) {
        const target = index + delta;
        actions.push(button(label, () => {
          const playlistTrackIDs = entries.map(track => track.id);
          [playlistTrackIDs[index], playlistTrackIDs[target]] = [playlistTrackIDs[target], playlistTrackIDs[index]];
          mutate(() => api(path + '/tracks/order', 'PUT', {revision, playlistTrackIDs}), id);
        }, {description: `${label} ${entry.song.title}, entry ${index + 1}`,
          disabled: state.changing || target < 0 || target >= entries.length}));
      }
      actions.push(button('Remove', () => mutate(() => api(path + '/tracks/' + entry.id, 'DELETE'), id), {
        description: `Remove ${entry.song.title}, entry ${index + 1}`, disabled: state.changing,
      }));
    }
    return trackRow(entry.song, () => playback.select(queue, index), {actions});
  }));
  region.append(list);
}

async function refreshPlaylistList() {
  const playlists = await api('/playlists');
  await savePlaylistList(playlists).catch(() => {});
  state.playlists = playlists;
}

async function mutate(action, changedId, {created = false, deletedId} = {}) {
  if (state.changing || !state.online) return;
  state.changing = true;
  notice();
  render();
  try {
    const result = await action();
    if (created) {
      changedId = result.id;
      state.openId = changedId;
      $('playlist-name').value = '';
    }
    if (state.openId === deletedId) {
      state.openId = null;
      state.detail = null;
    }
    await refreshPlaylistList();
    if (changedId !== null) {
      const request = detailRequest;
      const detail = await loadDetail(changedId);
      if (request === detailRequest && changedId === state.openId) state.detail = detail;
    }
  } catch (error) {
    if (error.status === 409 && changedId === state.openId) {
      try {
        state.detail = await loadDetail(changedId);
        notice('This playlist changed. The current order is shown.');
      } catch {
        notice('This playlist changed. Reopen it to load the current order.');
      }
    } else {
      notice(error.status === 503 ? 'The library is busy. Check the playlist before trying again.' :
        'Could not confirm the change. Reopen the playlist to check its current state.');
    }
  } finally {
    state.changing = false;
    render();
  }
}

$('create-playlist').addEventListener('submit', event => {
  event.preventDefault();
  const name = $('playlist-name').value.trim();
  if (!name) {
    notice('Enter a playlist name.');
    return;
  }
  mutate(() => api('/playlists', 'POST', {name}), null, {created: true});
});
let addSong;
const addDialog = $('add-dialog');

function showAdd(song) {
  addSong = song;
  $('add-playlist').replaceChildren(...state.playlists.map(({id, name}) => new Option(name, id)));
  addDialog.returnValue = '';
  addDialog.showModal();
}

addDialog.addEventListener('close', () => {
  if (addDialog.returnValue !== 'add' || !addSong) return;
  const id = Number($('add-playlist').value);
  const {id: songID, title} = addSong;
  mutate(async () => {
    await api(playlistPath(id) + '/tracks', 'POST', {songID});
    notice(`Added ${title}.`);
  }, id);
});

function render() {
  $('connection').hidden = state.online;
  $('connection').textContent = 'Offline · Downloads only';
  renderSongs();
  renderPlaylists();
  playback.publish();
}

function chooseTab(songsSelected) {
  $('songs').hidden = !songsSelected;
  $('playlists').hidden = songsSelected;
  $('songs-tab').setAttribute('aria-pressed', String(songsSelected));
  $('playlists-tab').setAttribute('aria-pressed', String(!songsSelected));
}

search.addEventListener('input', renderSongs);
$('songs-tab').addEventListener('click', () => chooseTab(true));
$('playlists-tab').addEventListener('click', () => chooseTab(false));

async function refreshLibrary() {
  const generation = ++state.refresh;
  if (!navigator.onLine) {
    state.online = false;
    playback.cancelWarm();
    render();
  }
  let catalog;
  if (navigator.onLine) {
    try {
      catalog = await api('/songs');
    } catch {
      if (generation === state.refresh) notice('The library could not be reached.');
    }
  }
  if (generation !== state.refresh) return;
  const downloads = await (catalog ? refreshDownloads(catalog) : listDownloads()).catch(() => new Map());
  if (generation !== state.refresh) return;
  state.online = Boolean(catalog && navigator.onLine);
  if (catalog) state.catalog = catalog;
  state.downloads = downloads;
  state.ready = true;
  if (!state.online) playback.cancelWarm();
  render();
  try {
    if (state.online) {
      await refreshPlaylistList();
    } else {
      const playlists = await loadPlaylistList();
      if (generation !== state.refresh) return;
      state.playlists = playlists;
    }
    const id = state.openId;
    if (id !== null) {
      const detail = await loadDetail(id);
      if (generation !== state.refresh) return;
      if (state.openId === id) state.detail = detail;
    }
  } catch {
    if (generation === state.refresh) notice('Could not refresh playlists.');
  }
  if (generation === state.refresh) render();
}

window.addEventListener('offline', refreshLibrary);
window.addEventListener('online', refreshLibrary);
navigator.serviceWorker?.addEventListener('message', event => {
  if (event.data?.type === 'audio-download-unavailable') {
    state.downloads.delete(Number(event.data.songId));
    render();
    refreshReady().catch(() => {});
  }
});
render();
initOffline().catch(() => {}).then(refreshLibrary);
