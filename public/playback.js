// Queue entries are copied at selection time, including duplicate occurrences.
export function createPlayback(audio, {songs, available, warming, update, failed}) {
  let queue = [];
  let index = -1;
  let message = '';
  let failure = false;
  let interrupted = false;
  let attempt = 0;
  let beforeChange = 0;
  const warmer = new Audio();
  warmer.preload = 'auto';

  function current() {
    return queue[index];
  }

  function publish() {
    update({song: current(), failure, interrupted, message, audio});
    const media = navigator.mediaSession;
    if (!media) return;
    media.playbackState = current() ? (audio.paused ? 'paused' : 'playing') : 'none';
    if (typeof media.setPositionState !== 'function') return;
    const duration = audio.duration;
    if (Number.isFinite(duration) && duration > 0 && audio.playbackRate > 0) {
      media.setPositionState({
        duration,
        position: Math.min(duration, Math.max(0, audio.currentTime)),
        playbackRate: audio.playbackRate,
      });
    } else {
      media.setPositionState();
    }
  }

  function cancelWarm() {
    if (!warmer.hasAttribute('src')) return;
    warmer.removeAttribute('src');
    warmer.load();
  }

  function nextChoice() {
    const following = queue.findIndex((song, i) => i > index && available(song));
    if (following >= 0) return {entries: queue, position: following};
    return {entries: songs().filter(available), position: 0};
  }

  function warmNext() {
    if (audio.paused || audio.readyState < 3 || navigator.connection?.saveData) {
      cancelWarm();
      return;
    }
    const hasHeadroom = Array.from({length: audio.buffered.length}, (_, i) => i).some(i =>
      audio.buffered.start(i) <= audio.currentTime &&
      audio.buffered.end(i) >= Math.min(audio.currentTime + 3, audio.duration)
    );
    if (!hasHeadroom) return;
    const {entries, position} = nextChoice();
    const next = entries[position];
    if (!next || next.audioUrl === current()?.audioUrl || !warming(next)) {
      cancelWarm();
      return;
    }
    if (warmer.getAttribute('src') !== next.audioUrl) {
      warmer.src = next.audioUrl;
      warmer.load();
    }
  }

  function clearMessage() {
    failure = false;
    interrupted = false;
    message = '';
  }

  function play() {
    const token = ++attempt;
    clearMessage();
    audio.play().catch(error => {
      if (token !== attempt) return;
      if (audio.error || error.name === 'NotSupportedError') {
        onFailure();
        return;
      }
      interrupted = true;
      message = 'Playback was interrupted. Tap Resume.';
      publish();
    });
    publish();
  }

  function setTrack(position, preserveWarm = false) {
    if (!preserveWarm || warmer.getAttribute('src') !== queue[position].audioUrl) cancelWarm();
    index = position;
    if (audio.getAttribute('src') === current().audioUrl) {
      if (failure || audio.error) audio.load();
      else audio.currentTime = 0;
    } else {
      audio.src = current().audioUrl;
    }
    const media = navigator.mediaSession;
    if (media && typeof MediaMetadata === 'function') {
      const {title, artist, album} = current();
      media.metadata = new MediaMetadata({title, artist, album: album ?? ''});
    }
    play();
  }

  function select(entries, position) {
    if (!entries[position] || !available(entries[position])) return;
    queue = entries.slice();
    setTrack(position);
  }

  function stop(reason) {
    ++attempt;
    cancelWarm();
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    index = -1;
    queue = [];
    clearMessage();
    message = reason;
    if (navigator.mediaSession) navigator.mediaSession.metadata = null;
    publish();
  }

  function next() {
    const {entries, position} = nextChoice();
    if (!entries.length) {
      stop('No songs are available for playback.');
      return;
    }
    queue = entries;
    setTrack(position, true);
  }

  function previous() {
    if (!current()) return;
    if (audio.currentTime >= 3 || index === 0) {
      setTrack(index);
      return;
    }
    for (let i = index - 1; i >= 0; i--) {
      if (available(queue[i])) {
        setTrack(i);
        return;
      }
    }
    setTrack(index);
  }

  function resume() {
    if (!current()) next();
    else if (failure) retry();
    else play();
  }

  function pause() {
    ++attempt;
    audio.pause();
    publish();
  }

  function seek(seconds) {
    if (!Number.isFinite(seconds) || !Number.isFinite(audio.duration)) return;
    audio.currentTime = Math.min(audio.duration, Math.max(0, seconds));
    publish();
  }

  function retry() {
    if (current()) setTrack(index);
  }

  function onFailure() {
    if (!current() || failure) return;
    ++attempt;
    clearMessage();
    failure = true;
    message = `Could not play ${current().title}. Retry or skip to the next song.`;
    audio.pause();
    cancelWarm();
    publish();
    failed(current());
  }

  for (const event of ['playing', 'pause', 'timeupdate', 'seeked', 'durationchange', 'ratechange', 'loadedmetadata', 'progress']) {
    audio.addEventListener(event, () => {
      publish();
      if (['playing', 'timeupdate', 'progress'].includes(event)) warmNext();
    });
  }
  for (const event of ['waiting', 'stalled', 'pause']) audio.addEventListener(event, cancelWarm);
  audio.addEventListener('error', onFailure);
  audio.addEventListener('ended', () => {
    if (!failure && current()) {
      beforeChange = performance.now();
      next();
    }
  });
  audio.addEventListener('playing', () => {
    if (!beforeChange) return;
    performance.measure('audio-track-transition', {start: beforeChange, end: performance.now()});
    beforeChange = 0;
  });
  const actions = {play: resume, pause, nexttrack: next, previoustrack: previous, seekto: ({seekTime}) => seek(seekTime)};
  for (const [action, handler] of Object.entries(actions)) {
    try { navigator.mediaSession?.setActionHandler(action, handler); } catch { /* Unsupported action. */ }
  }
  return {select, next, previous, resume, pause, seek, retry, publish, cancelWarm};
}
