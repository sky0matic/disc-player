import './style.css';
import { getAccessToken, handleRedirect, hasClientId, isLoggedIn, login, logout } from './auth';
import { ApiError, apiErrorText, spotify } from './api';
import { extractPalette } from './color';
import { type PhysicalArt, cachedPhysicalArt, findPhysicalArt, setArtLog } from './artwork';
import { keepAlive, primeKeepAlive, reclaimMediaSession } from './media';
import {
  type Album,
  type Device,
  type Playlist,
  type QueueItem,
  fetchAlbum,
  fetchNextAlbum,
  fetchMyId,
  fetchPlaylistName,
  fetchRecentPlaylistContexts,
  type RecentContext,
  fetchPlaylists,
  fetchQueue,
  fetchRemoteState,
  listDevices,
  remote,
} from './remote';
import { fullscreenSupported, isFullscreen, savedKeepOn, setKeepOn, toggleFullscreen, wakeLockSupported } from './screen';

// ---------- DOM ----------
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const screens = {
  login: $('screen-login'),
  start: $('screen-start'),
  player: $('screen-player'),
};
const el = {
  loginText: $('login-text'),
  btnLogin: $<HTMLButtonElement>('btn-login'),
  startText: $('start-text'),
  btnStart: $<HTMLButtonElement>('btn-start'),
  btnLogout: $<HTMLButtonElement>('btn-logout'),
  btnMenu: $<HTMLButtonElement>('btn-menu'),
  menu: $('menu'),
  modeHere: $<HTMLButtonElement>('mode-here'),
  modeRemote: $<HTMLButtonElement>('mode-remote'),
  modeHint: $('mode-hint'),
  rowWake: $('row-wake'),
  toggleWake: $<HTMLInputElement>('toggle-wake'),
  btnFullscreen: $<HTMLButtonElement>('btn-fullscreen'),
  btnLibrary: $<HTMLButtonElement>('btn-library'),
  library: $('library'),
  libraryGrid: $('library-grid'),
  libraryStatus: $('library-status'),
  btnLibraryClose: $<HTMLButtonElement>('btn-library-close'),
  sheetBackdrop: $('sheet-backdrop'),
  discFlip: $('disc-flip'),
  caseBack: $('case-back'),
  caseTitle: $('case-title'),
  caseSub: $('case-sub'),
  caseStatus: $('case-status'),
  caseTracks: $('case-tracks'),
  caseSpineL: $('case-spine-l'),
  caseSpineR: $('case-spine-r'),
  jacketArt: $('jacket-art'),
  backFace: $('back-face'),
  backScan: $<HTMLImageElement>('back-scan'),
  btnBackSwitch: $<HTMLButtonElement>('btn-back-switch'),
  viewButtons: [...document.querySelectorAll<HTMLButtonElement>('.view-toggle button')],
  btnQueue: $<HTMLButtonElement>('btn-queue'),
  queue: $('queue'),
  queueList: $('queue-list'),
  queueStatus: $('queue-status'),
  btnQueueClose: $<HTMLButtonElement>('btn-queue-close'),
  volumeRow: $('volume-row'),
  volume: $<HTMLInputElement>('volume'),
  devices: $('devices'),
  devicesList: $('devices-list'),
  devicesStatus: $('devices-status'),
  btnDevicesClose: $<HTMLButtonElement>('btn-devices-close'),
  deviceBtn: $<HTMLButtonElement>('device-label'),
  context: $('context-label'),
  disc: $<HTMLButtonElement>('disc'),
  discSpin: $('disc-spin'),
  discArts: [...document.querySelectorAll<HTMLElement>('#disc-spin .disc-art')],
  title: $('title'),
  artist: $('artist'),
  album: $('album'),
  btnLike: $<HTMLButtonElement>('btn-like'),
  seek: $<HTMLInputElement>('seek'),
  tElapsed: $('t-elapsed'),
  tDuration: $('t-duration'),
  btnShuffle: $<HTMLButtonElement>('btn-shuffle'),
  btnPrev: $<HTMLButtonElement>('btn-prev'),
  btnPlay: $<HTMLButtonElement>('btn-play'),
  btnNext: $<HTMLButtonElement>('btn-next'),
  btnRepeat: $<HTMLButtonElement>('btn-repeat'),
  device: $('device-label'),
  deviceText: $('device-text'),
  btnHere: $<HTMLButtonElement>('btn-here'),
  toast: $('toast'),
  bgArt: [...document.querySelectorAll<HTMLElement>('.bg-art')],
};


function show(name: keyof typeof screens) {
  for (const [k, s] of Object.entries(screens)) s.hidden = k !== name;
}

let toastTimer = 0;
function toast(msg: string) {
  if (overlay) return;
  el.toast.textContent = msg;
  el.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el.toast.classList.remove('show'), 3500);
}

const fmt = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

// ---------- State ----------
const VOLUME_KEY = 'disc.volume';
let VOLUME = (() => {
  try {
    const v = Number(localStorage.getItem(VOLUME_KEY));
    return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.8;
  } catch {
    return 0.8;
  }
})();
let player: Spotify.Player | null = null;
let deviceId = '';
let state: Spotify.PlaybackState | null = null;
let stateAt = 0; // performance.now() when `state` arrived
let currentUri = '';
let liked = false;
// A song can be "relinked" (same song, different regional copy). Liked Songs may hold
// either URI, so check both and save the original.
let libraryUris: string[] = [];
let seeking = false;
let bgLayer = 0;
let currentAlbumUri = '';
let pausedAt = 0; // when the SDK last reported a pause
let userPausedAt = 0; // when *we* last asked to pause

// ---------- Playback mode ----------
// 'here': the browser plays (Web Playback SDK). 'remote': Disc Player shows and
// controls the Spotify app (or any other device), which does the playing.
type Mode = 'here' | 'remote';
const MODE_KEY = 'disc.mode';
const isPhone = () => matchMedia('(pointer: coarse)').matches && /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
function savedMode(): Mode {
  try {
    const m = localStorage.getItem(MODE_KEY);
    if (m === 'here' || m === 'remote') return m;
  } catch {
    /* ignore */
  }
  return isPhone() ? 'remote' : 'here';
}
let mode: Mode = savedMode();

// OBS overlay (?overlay): only the spinning CD on a transparent page, sized to the
// window. It never plays audio; it shows what's playing on the account (remote mode).
const overlayParam = () => {
  const q = new URLSearchParams(location.search);
  return q.has('overlay') || q.get('view') === 'overlay' || q.get('mode') === 'overlay';
};
let overlay = false;
let remoteDevice: Device | null = null;

/** Every playback command goes through here, whichever mode is on. */
const ctl = {
  ready: () => (mode === 'here' ? player !== null : true),
  pause: () => (mode === 'here' ? player?.pause() : remote.pause().finally(pollSoon)),
  resume: () => (mode === 'here' ? player?.resume() : resumeRemote()),
  togglePlay: () => (mode === 'here' ? player?.togglePlay() : (state?.paused ?? true) ? ctl.resume() : ctl.pause()),
  next: () => (mode === 'here' ? player?.nextTrack() : remote.next().finally(pollSoon)),
  previous: () => (mode === 'here' ? player?.previousTrack() : remote.previous().finally(pollSoon)),
  seek: (ms: number) => (mode === 'here' ? player?.seek(ms) : remote.seek(ms).finally(pollSoon)),
  // Only the browser player's own volume; never touch the phone's volume in remote mode.
  setVolume: (v: number) => (mode === 'here' ? player?.setVolume(v) : Promise.resolve()),
};

// Remote mode: ask Spotify what's playing every 1.5 s while the app is on screen.
let pollTimer = 0;
let polling = false;
async function poll() {
  clearTimeout(pollTimer);
  if (mode !== 'remote' || !isLoggedIn()) return;
  if (document.visibilityState === 'visible' && !polling) {
    polling = true;
    try {
      const r = await fetchRemoteState();
      remoteDevice = r.device;
      syncRemoteVolume();
      onState(r.state);
    } catch (err) {
      console.warn('[remote]', err);
    } finally {
      polling = false;
    }
  }
  // Check again soon, and right when the current song should end.
  let next = state && !state.paused ? 1000 : 1500;
  if (state && !state.paused) next = Math.min(next, Math.max(250, state.duration - currentPos() + 250));
  pollTimer = window.setTimeout(poll, next);
}
function pollSoon() {
  clearTimeout(pollTimer);
  pollTimer = window.setTimeout(poll, 350);
}

function startRemote() {
  deviceId = '';
  show('player');
  setAway(true);
  void poll();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void poll();
  });
}

function setMode(m: Mode) {
  try {
    localStorage.setItem(MODE_KEY, m);
  } catch {
    /* ignore */
  }
  location.reload();
}

// Which Spotify device to play on in "Spotify app" mode. Spotify itself resumes on the
// *last active* device (e.g. a TV box), so we pick: the device chosen in the picker,
// else this phone's Spotify app (a Smartphone), else whatever is active.
const PREF_KEY = 'disc.device';
function savedDeviceId(): string {
  try {
    return localStorage.getItem(PREF_KEY) ?? '';
  } catch {
    return '';
  }
}
function saveDeviceId(id: string) {
  try {
    localStorage.setItem(PREF_KEY, id);
  } catch {
    /* ignore */
  }
}

async function preferredDevice(): Promise<Device | undefined> {
  const devices = await listDevices();
  const saved = savedDeviceId();
  return (
    devices.find((d) => d.id === saved) ??
    devices.find((d) => d.type === 'Smartphone' && d.is_active) ??
    devices.find((d) => d.type === 'Smartphone') ??
    devices.find((d) => d.is_active) ??
    devices[0]
  );
}

/** The device to start something on: this browser, or the preferred Spotify device. */
async function targetDevice(): Promise<string | undefined> {
  if (mode === 'here') return deviceId || undefined;
  return (await preferredDevice())?.id;
}

/** Resume in "Spotify app" mode, on the preferred device (moving playback there if needed). */
async function resumeRemote() {
  const pick = await preferredDevice();
  if (!pick) throw new Error('no device');
  if (state && remoteDevice && remoteDevice.id !== pick.id) await remote.transfer(pick.id, true);
  else await remote.resume(pick.id);
  pollSoon();
}

const REPEAT_MODES = ['off', 'context', 'track'] as const;
const REPEAT_LABELS = ['Repeat: off', 'Repeat: all', 'Repeat: one'];

// ---------- SDK ----------
function loadSdk(): Promise<void> {
  return new Promise((resolve) => {
    if (window.Spotify) return resolve();
    window.onSpotifyWebPlaybackSDKReady = () => resolve();
    const s = document.createElement('script');
    s.src = 'https://sdk.scdn.co/spotify-player.js';
    s.async = true;
    document.head.appendChild(s);
  });
}

async function startSdk() {
  show('start');
  el.startText.textContent = 'Connecting to Spotify…';
  el.btnStart.disabled = true;
  await loadSdk();

  player = new Spotify.Player({
    name: 'Disc Player',
    volume: VOLUME,
    getOAuthToken: (cb) => {
      getAccessToken()
        .then(cb)
        .catch(() => toLogin('Your Spotify session expired. Connect again.'));
    },
  });

  player.addListener('ready', ({ device_id }) => {
    deviceId = device_id;
    el.startText.textContent = 'Connected. Tap start to bring your music here.';
    el.btnStart.disabled = false;
  });
  player.addListener('not_ready', () => toast('Player went offline — reconnecting…'));
  player.addListener('initialization_error', ({ message }) => {
    console.error(message);
    el.startText.textContent =
      "This browser can't play Spotify (it needs DRM / Widevine). Try Chrome, Edge or Firefox with DRM enabled.";
  });
  player.addListener('authentication_error', ({ message }) => {
    console.error(message);
    toLogin('Spotify rejected the login. Connect again.');
  });
  player.addListener('account_error', () => {
    el.startText.textContent = 'Playback needs a Spotify Premium account.';
  });
  player.addListener('playback_error', ({ message }) => toast(`Playback error: ${message}`));
  player.addListener('player_state_changed', onState);

  const ok = await player.connect();
  if (!ok) el.startText.textContent = 'Could not connect the player. Reload to try again.';
}

async function bringPlaybackHere(play: boolean) {
  try {
    await spotify.transferPlayback(deviceId, play);
  } catch (err) {
    console.warn(err);
    toast('Could not move playback here. Start a song in any Spotify app first.');
  }
}

// ---------- Rendering ----------
function setAway(away: boolean) {
  el.device.classList.toggle('away', away);
  if (mode === 'remote') {
    el.deviceText.textContent = away ? 'Nothing playing in Spotify' : `Playing on ${remoteDevice?.name ?? 'Spotify'}`;
    el.btnHere.textContent = 'Open Spotify';
  } else {
    el.deviceText.textContent = away ? 'Not playing on this device' : 'Playing on Disc Player';
    el.btnHere.textContent = 'Play here';
  }
  el.btnHere.hidden = !away;
}

function onState(s: Spotify.PlaybackState | null) {
  if (s?.paused && (!state || !state.paused)) pausedAt = performance.now();
  const startedPlaying = !!s && !s.paused && (!state || state.paused);
  const newTrack = !!s && s.track_window.current_track?.uri !== state?.track_window.current_track?.uri;
  state = s;
  if (learnLikedUntil) learnLikedContext(s?.context?.uri);
  if (mode === 'here') {
    keepAlive(!!s && !s.paused);
    updatePositionState(s);
  }
  // Spotify's iframe grabs the notification whenever it starts audio: take it back.
  if (mode === 'here' && s && !s.paused && (startedPlaying || newTrack)) {
    reclaimMediaSession(400);
    reclaimMediaSession(1500);
  }
  stateAt = performance.now();

  screens.player.classList.toggle('idle', !s);
  if (!s) {
    screens.player.classList.remove('playing');
    setAway(true);
    if (!currentUri) {
      el.title.textContent = mode === 'remote' ? 'Nothing playing' : 'Nothing playing here';
      if (mode === 'remote') {
        el.artist.textContent = 'Pick a playlist, or start something in the Spotify app.';
        el.album.textContent = '';
      } else {
        el.artist.textContent = 'Start something in any Spotify app and pick “Disc Player”,';
        el.album.textContent = 'or tap “Play here” to resume.';
      }
    }
    updatePlayLabels(false);
    return;
  }

  setAway(false);
  const playing = !s.paused;
  screens.player.classList.toggle('playing', playing);
  updatePlayLabels(playing);

  el.btnShuffle.setAttribute('aria-pressed', String(s.shuffle));
  el.btnRepeat.setAttribute('aria-pressed', String(s.repeat_mode !== 0));
  el.btnRepeat.dataset.mode = REPEAT_MODES[s.repeat_mode];
  el.btnRepeat.setAttribute('aria-label', REPEAT_LABELS[s.repeat_mode]);
  el.tDuration.textContent = fmt(s.duration);

  const t = s.track_window.current_track;
  if (t && t.uri !== currentUri && isFlipped() && caseAlbum?.uri === t.album.uri) queueMicrotask(markCurrentTrack);
  if (t && t.uri !== currentUri) {
    const albumChanged = currentAlbumUri !== '' && t.album.uri !== currentAlbumUri;
    currentAlbumUri = t.album.uri;
    // Hidden tabs don't run animations, so never hold playback for one there.
    const animate = albumChanged && !reducedMotion && !screens.player.hidden && document.visibilityState === 'visible';
    if (animate && mode === 'here') holdPlayback(!s.paused);
    void onTrackChange(t, s, animate);
  }
}

function updatePlayLabels(playing: boolean) {
  const label = playing ? 'Pause' : 'Play';
  el.btnPlay.setAttribute('aria-label', label);
  el.disc.setAttribute('aria-label', label);
  if (mode === 'here' && 'mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
}

const decoded = new Map<string, HTMLImageElement>(); // keeps decoded covers alive
async function preload(url: string) {
  if (decoded.has(url)) return;
  const img = new Image();
  img.src = url;
  try {
    await img.decode();
    decoded.set(url, img);
    if (decoded.size > 12) decoded.delete(decoded.keys().next().value as string);
  } catch {
    /* fine: the browser will just load it normally */
  }
}

let discArtUrl = '';
let artFront = 0; // which of the two cover layers is showing
function setDiscArt(url: string, scan = false) {
  if (url === discArtUrl) return;
  discArtUrl = url;
  const back = el.discArts[artFront ^ 1];
  const front = el.discArts[artFront];
  back.style.backgroundImage = `url("${url}")`;
  // Let the browser paint the hidden layer first (two frames), then cross-fade.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (discArtUrl !== url) return;
      el.disc.classList.toggle('scan', scan); // real disc scan: no drawn silver ring
      back.classList.remove('standby');
      front.classList.add('standby');
      artFront ^= 1;
    }),
  );
}

let swapping = false;
let pendingArt = '';
let pendingScan = false;

// While a disc is being changed the new song must not be heard: mute + pause the
// moment the new album shows up, and restart it from 0:00 once the disc is in.
let hold: { wasPlaying: boolean; since: number } | null = null;
let holdSafety = 0;

function holdPlayback(wasPlaying: boolean) {
  if (!ctl.ready()) return;
  if (hold) {
    hold.wasPlaying ||= wasPlaying;
    return;
  }
  hold = { wasPlaying, since: performance.now() };
  userPausedAt = performance.now();
  void ctl.setVolume(0);
  void ctl.pause();
  clearTimeout(holdSafety);
  holdSafety = window.setTimeout(() => void releaseHold(), 8000); // never get stuck silent
}

async function releaseHold() {
  const h = hold;
  if (!h || !ctl.ready()) return;
  hold = null;
  clearTimeout(holdSafety);
  if (h.wasPlaying) {
    await ctl.seek(0);
    await ctl.resume();
    await new Promise((r) => setTimeout(r, 120)); // let any old buffered audio drain
  }
  await ctl.setVolume(VOLUME);
}

/** Put a new album on the disc; with a little disc-change animation when the album changed. */
let pendingReady: Promise<void> = Promise.resolve();

async function changeDisc(url: string, animate: boolean, ready: Promise<void> = preload(url), scan = false) {
  pendingArt = url;
  pendingScan = scan;
  pendingReady = ready;
  if (swapping) return; // the running swap picks up pendingArt and releases the hold
  if (!animate || reducedMotion || screens.player.hidden || document.visibilityState !== 'visible') {
    await ready;
    if (pendingArt === url) setDiscArt(url, scan);
    await releaseHold();
    return;
  }
  swapping = true;
  try {
    await swapOnDisc();
  } finally {
    swapping = false;
    setDiscArt(pendingArt, pendingScan);
  }
  await releaseHold();
}

// ---------- Real CD / back scans (Cover Art Archive) ----------
let physicalFor = ''; // album the scans below belong to

/** Put the disc (real scan if known, else the cover) and the back for a new album. */
function discForAlbum(t: Spotify.Track, cover: string, animate: boolean) {
  const albumUri = t.album.uri;
  const cached = cachedPhysicalArt(albumUri); // undefined = never looked up
  physicalFor = albumUri;
  el.jacketArt.style.backgroundImage = `url("${cover}")`;
  applyBack(cached?.back);
  const discUrl = cached?.cd ?? cover;
  void changeDisc(discUrl, animate, preload(discUrl), !!cached?.cd);
  if (cached === undefined) void lookupPhysical(t, albumUri);
}

async function lookupPhysical(t: Spotify.Track, albumUri: string) {
  let upc: string | undefined;
  try {
    upc = (await fetchAlbum(albumUri)).upc;
  } catch {
    /* no barcode: search by name instead */
  }
  const art: PhysicalArt | null = await findPhysicalArt({ uri: albumUri, name: t.album.name, artist: t.artists[0]?.name ?? '', upc });
  if (physicalFor !== albumUri || !art) return;
  applyBack(art.back);
  if (art.cd) {
    await preload(art.cd);
    while (swapping) await new Promise((r) => setTimeout(r, 100)); // let a disc change finish
    if (physicalFor === albumUri) setDiscArt(art.cd, true);
  }
}

function applyBack(url?: string) {
  el.backFace.classList.toggle('scan', !!url);
  el.backFace.classList.remove('show-list');
  el.btnBackSwitch.hidden = !url;
  el.btnBackSwitch.textContent = 'Tracklist';
  el.backScan.hidden = !url;
  if (url) el.backScan.src = url;
  else el.backScan.removeAttribute('src');
}

/** Main view: the old disc rolls off to the right and the new one rolls in from the left,
 *  turning clockwise like it does while playing (rolling right = clockwise). */
async function swapOnDisc() {
  const d = el.disc;
  await d.animate(
    [
      { transform: 'translateX(0) rotate(0deg)', opacity: 1 },
      { transform: 'translateX(70vw) rotate(200deg)', opacity: 0 },
    ],
    { duration: 300, easing: 'cubic-bezier(0.5, 0, 0.75, 0)', fill: 'forwards' },
  ).finished;
  // The new cover has been loading while the old disc rolled away; usually it's ready.
  await Promise.race([pendingReady, new Promise((r) => setTimeout(r, 1500))]);
  setDiscArt(pendingArt);
  await d.animate(
    [
      { transform: 'translateX(-70vw) rotate(-200deg)', opacity: 0 },
      { transform: 'translateX(0) rotate(0deg)', opacity: 1 },
    ],
    { duration: 460, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' },
  ).finished;
  d.getAnimations().forEach((a) => a.cancel());
}

/** Load the next song's cover, and its album's real CD / back scans, ahead of time,
 *  so the next disc change has them ready. */
async function prefetchNextCover(s?: Spotify.PlaybackState) {
  try {
    const sdkNext = s?.track_window.next_tracks?.[0];
    const next = sdkNext
      ? {
          uri: sdkNext.album.uri,
          name: sdkNext.album.name,
          artist: sdkNext.artists[0]?.name ?? '',
          images: sdkNext.album.images.map((i) => ({ url: i.url, width: i.width ?? undefined })),
        }
      : mode === 'remote'
        ? await fetchNextAlbum()
        : null;
    if (!next) return;
    const url = [...next.images].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
    if (url) await preload(url);
    if (next.uri === state?.track_window.current_track?.album.uri) return; // same album: nothing new
    if (cachedPhysicalArt(next.uri) !== undefined) return; // already known
    let upc: string | undefined;
    try {
      upc = (await fetchAlbum(next.uri)).upc;
    } catch {
      /* search by name instead */
    }
    const art = await findPhysicalArt({ uri: next.uri, name: next.name, artist: next.artist, upc });
    if (art?.cd) await preload(art.cd);
    if (art?.back) await preload(art.back);
  } catch {
    /* only an optimisation */
  }
}

/** Overlay: just put the new cover on the disc (rolling discs on an album change). */
async function overlayTrackChange(t: Spotify.Track, animate: boolean) {
  currentUri = t.uri;
  const large = [...t.album.images].sort((a, b) => (b.width ?? 0) - (a.width ?? 0))[0]?.url;
  if (!large) return;
  discForAlbum(t, large, animate);
  void prefetchNextCover();
}

/** Song info + cover for the phone's media notification / lock screen. */
function updateMediaMetadata(t: Spotify.Track, artists: string) {
  if (mode !== 'here' || !('mediaSession' in navigator)) return; // remote: the Spotify app shows it
  const images = [...t.album.images].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  navigator.mediaSession.metadata = new MediaMetadata({
    title: t.name,
    artist: artists,
    album: t.album.name,
    artwork: images.map((i) => ({ src: i.url, sizes: `${i.width ?? 300}x${i.height ?? 300}`, type: 'image/jpeg' })),
  });
}

/** Keep the notification's progress bar in step with the song. */
function updatePositionState(s: Spotify.PlaybackState | null) {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
  try {
    if (!s || !s.duration) return navigator.mediaSession.setPositionState();
    navigator.mediaSession.setPositionState({
      duration: s.duration / 1000,
      playbackRate: 1,
      position: Math.min(s.duration, Math.max(0, s.position)) / 1000,
    });
  } catch {
    /* some browsers reject odd values; not worth surfacing */
  }
}

async function onTrackChange(t: Spotify.Track, s: Spotify.PlaybackState, animate: boolean) {
  if (overlay) return overlayTrackChange(t, animate);
  currentUri = t.uri;
  // Like status first, so the heart never shows the previous song's state.
  const original = t.linked_from?.uri;
  libraryUris = original && original !== t.uri ? [original, t.uri] : [t.uri];
  setLiked(false);
  void refreshLiked();
  const artists = t.artists.map((a) => a.name).join(', ');
  el.title.textContent = t.name;
  scheduleTitleScroll();
  el.artist.textContent = artists;
  el.album.textContent = t.album.name;
  el.context.textContent = s.context?.metadata?.name ? `Playing from ${s.context.metadata.name}` : 'Now playing';
  document.title = `${t.name} · ${artists}`;
  updateMediaMetadata(t, artists);

  const images = [...t.album.images].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const large = images[0]?.url;
  const small = images[images.length - 1]?.url;

  // Start the disc change right away (the cover loads during the roll-out); the
  // colours and background are worked out alongside and applied a bit later.
  if (large) discForAlbum(t, large, animate);
  else void releaseHold();
  void prefetchNextCover(s);
  if (isFlipped()) void showCase();
  if (!el.queue.hidden) void loadQueue();
  const palette = small ? await extractPalette(small) : null;
  if (currentUri !== t.uri) return; // skipped again while we were working
  const backdrop = palette?.backdrop ?? small ?? large;
  // The new song's first second is when Spotify's player is busiest, so the
  // full-screen background change waits until things have settled.
  await new Promise((r) => setTimeout(r, animate ? 1800 : 700));
  if (currentUri !== t.uri) return;
  await new Promise((r) => ('requestIdleCallback' in window ? requestIdleCallback(() => r(null), { timeout: 600 }) : setTimeout(r, 0)));
  if (currentUri !== t.uri) return;
  if (backdrop) {
    // Cross-fade the blurred background between the two layers.
    const next = el.bgArt[bgLayer ^ 1];
    next.style.backgroundImage = `url("${backdrop}")`;
    next.classList.add('on');
    el.bgArt[bgLayer].classList.remove('on');
    bgLayer ^= 1;
  }
  if (palette) {
    document.documentElement.style.setProperty('--bg', palette.bg);
    document.documentElement.style.setProperty('--accent', palette.accent);
  }


}

/** Ask Spotify whether the current song is in Liked Songs (one retry). */
// Songs unliked from Disc Player while their Liked Songs context keeps playing.
const unlikedHere = new Set<string>();

/** Playing from the user's Liked Songs ("spotify:user:<id>:collection")? */
// Spotify can report Liked Songs as a playlist (spotify:playlist:37i9dQZF1F…), so
// playlists are also recognised by their name, looked up once per playlist.
const LIKED_NAMES = /^(liked songs|titres lik[ée]s|chansons aim[ée]es|canciones que te gustan|lieblingssongs|músicas curtidas|brani che ti piacciono|gelikete nummers)$/i;
const likedPlaylist = new Map<string, boolean>(); // playlist URI → is it Liked Songs?

// The playlist address Spotify reports for Liked Songs, learned when the app starts them.
const LIKED_CTX_KEY = 'disc.likedContext';
let likedContextUri = (() => {
  try {
    return localStorage.getItem(LIKED_CTX_KEY) ?? '';
  } catch {
    return '';
  }
})();
let learnLikedUntil = 0;
function learnLikedContext(uri: string | null | undefined) {
  if (!uri || performance.now() > learnLikedUntil || /:collection(:|$)/.test(uri)) return;
  learnLikedUntil = 0;
  likedContextUri = uri;
  try {
    localStorage.setItem(LIKED_CTX_KEY, uri);
  } catch {
    /* ignore */
  }
  debugLine(`learned Liked Songs = ${uri}`);
  void refreshLiked();
}

function checkLikedPlaylist(uri: string) {
  if (likedPlaylist.has(uri)) return;
  likedPlaylist.set(uri, false); // don't ask twice
  void fetchPlaylistName(uri)
    .then((name) => {
      const isLiked = LIKED_NAMES.test(name.trim());
      likedPlaylist.set(uri, isLiked);
      debugLine(`playlist ${uri} is named "${name}" → liked songs: ${isLiked}`);
      if (isLiked) void refreshLiked();
    })
    .catch((err) => debugLine(`playlist ${uri}: name lookup failed (${apiErrorText(err) || String(err)})`));
}

const fromLikedSongs = () => {
  const ctx = state?.context as { uri?: string | null; metadata?: { context_type?: string } | null } | undefined;
  const uri = ctx?.uri ?? '';
  if (/:collection(:|$)/.test(uri) || ctx?.metadata?.context_type === 'collection') return true;
  if (likedContextUri && uri === likedContextUri) return true;
  if (uri.startsWith('spotify:playlist:')) {
    checkLikedPlaylist(uri);
    return likedPlaylist.get(uri) === true;
  }
  return false;
};

// ?debug: a small line at the bottom showing what Spotify reports for the like check.
const DEBUG = new URLSearchParams(location.search).has('debug');
function debugLine(text: string) {
  if (!DEBUG) return;
  let d = document.getElementById('debug-line');
  if (!d) {
    d = document.createElement('div');
    d.id = 'debug-line';
    d.style.cssText = 'position:fixed;left:8px;right:8px;bottom:8px;z-index:99;font:11px/1.35 ui-monospace,monospace;color:#fff;background:rgba(0,0,0,.75);padding:6px 8px;border-radius:8px;word-break:break-all;pointer-events:none';
    document.body.append(d);
  }
  debugLines.push(text);
  if (debugLines.length > 6) debugLines.shift();
  d.textContent = debugLines.join('\n');
  d.style.whiteSpace = 'pre-wrap';
}
const debugLines: string[] = [];
setArtLog((m) => debugLine(`[scans] ${m}`));

async function refreshLiked() {
  if (overlay) return;
  const uri = currentUri;
  const uris = libraryUris;
  if (!uri) return;
  // Everything played from Liked Songs is liked, even when Spotify's check only
  // matches another version of the song (single vs. album track, regional copy).
  const inLiked = fromLikedSongs() && !unlikedHere.has(uri);
  if (inLiked) setLiked(true);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const status = await spotify.savedStatus(uris);
      if (currentUri === uri) setLiked(status.some(Boolean) || (fromLikedSongs() && !unlikedHere.has(uri)));
      debugLine(`ctx=${state?.context?.uri ?? 'null'} type=${(state?.context?.metadata as { context_type?: string } | undefined)?.context_type ?? '-'} liked-ctx=${fromLikedSongs()} | check ${uris.join(',')} → ${JSON.stringify(status)}`);
      return;
    } catch (err) {
      console.warn('[like] could not check library', err);
      debugLine(`ctx=${state?.context?.uri ?? 'null'} liked-ctx=${fromLikedSongs()} | check ${uris.join(',')} FAILED: ${apiErrorText(err) || String(err)}`);
      await new Promise((r) => setTimeout(r, 800));
    }
  }
}

function setLiked(v: boolean) {
  liked = v;
  el.btnLike.setAttribute('aria-pressed', String(v));
  el.btnLike.setAttribute('aria-label', v ? 'Remove from Liked Songs' : 'Save to Liked Songs');
}

// Disc rotation: 33⅓ RPM, with a short spin-up on play and a longer coast-down on pause.
// The turning itself is a Web Animation, which the browser runs off the main thread,
// so the disc keeps spinning smoothly even when the page is busy (e.g. while Spotify
// sets up the next song). Each frame we only ease its playbackRate between 0 and 1.
const RPM = 100 / 3;
const TURN_MS = 60_000 / RPM; // 1.8 s per turn
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const MAX_RATE = reducedMotion ? 0.25 : 1;
const SPIN_UP_MS = 700;
const SPIN_DOWN_MS = 1400;
let rate = 0;
let appliedRate = -1;
let lastFrame = performance.now();
let spinAnims: Animation[] = [];

function spinAnimations(): Animation[] {
  if (spinAnims.length === 0) {
    spinAnims = [el.discSpin].map((art) => {
      const a = art.animate([{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }], {
        duration: TURN_MS,
        iterations: Infinity,
      });
      a.playbackRate = 0;
      return a;
    });
  }
  return spinAnims;
}

function spinDisc(now: number) {
  const dt = Math.min(100, now - lastFrame); // clamp after the tab was in the background
  lastFrame = now;
  // Spotify reports "paused" for a moment while it loads the next song. Only slow
  // the disc for a real pause: one we asked for, or one that lasts over 0.5 s.
  const blip = state?.paused && now - pausedAt < 500 && now - userPausedAt > 1000;
  const playing = state !== null && (!state.paused || !!blip);
  const target = playing ? MAX_RATE : 0;
  const tau = playing ? SPIN_UP_MS / 3 : SPIN_DOWN_MS / 3; // ~95% of the way in SPIN_*_MS
  rate += (target - rate) * (1 - Math.exp(-dt / tau));
  if (!playing && rate < 0.002) rate = 0;
  if (playing && MAX_RATE - rate < 0.002) rate = MAX_RATE;

  const anims = spinAnimations();
  // Only touch the animation when the rate really changed (keeps it on the compositor).
  if (Math.abs(rate - appliedRate) > 0.004 || (rate === 0 && appliedRate !== 0) || (rate === MAX_RATE && appliedRate !== MAX_RATE)) {
    appliedRate = rate;
    for (const a of anims) {
      if (typeof a.updatePlaybackRate === 'function') a.updatePlaybackRate(rate);
      else a.playbackRate = rate;
    }
  }
}

/** Current playback position in ms, extrapolated between SDK events. */
function currentPos(): number {
  if (!state) return 0;
  const pos = state.paused ? state.position : state.position + (performance.now() - stateAt);
  return Math.min(state.duration, pos);
}

// Smooth progress between SDK events.
let lastSecond = -1;
function tick(now: number = performance.now()) {
  spinDisc(now);
  if (state && !seeking && state.duration > 0) {
    const pos = currentPos();
    const ratio = pos / state.duration;
    el.seek.value = String(Math.round(ratio * 1000));
    el.seek.style.setProperty('--pct', `${(ratio * 100).toFixed(2)}%`);
    const sec = Math.floor(pos / 1000);
    if (sec !== lastSecond) {
      lastSecond = sec;
      el.tElapsed.textContent = fmt(pos);
    }
  }
  requestAnimationFrame(tick);
}

// ---------- Actions ----------
async function togglePlay() {
  if (!ctl.ready()) return;
  if (mode === 'here') primeKeepAlive(); // a tap is a gesture: make sure the keep-alive audio may play
  if (!state) {
    if (mode === 'here') return bringPlaybackHere(true);
    try {
      await resumeRemote();
    } catch {
      toast('Open the Spotify app on this phone first, then try again.');
    }
    return;
  }
  if (mode === 'remote' && state.paused) {
    try {
      await resumeRemote();
    } catch {
      toast('Open the Spotify app on this phone first, then try again.');
    }
    return;
  }
  if (!state.paused) userPausedAt = performance.now();
  await ctl.togglePlay();
}

const REASONS: Record<string, string> = {
  not_paused: 'while playing',
  context_disallow: 'for what is playing (e.g. a single song or a radio)',
  endless_context: 'for this endless/radio queue',
  dj_disallow: 'while the DJ is on',
  smart_shuffle: 'while Smart Shuffle is on',
};
const explain = (reasons?: string[]) => (reasons?.length ? REASONS[reasons[0]] ?? `(${reasons[0]})` : '');

/** Try on this player first; if Spotify says no device/command failed, try the active device. */
async function onActiveDevice(cmd: (device?: string) => Promise<unknown>) {
  try {
    await cmd(deviceId || undefined);
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 || err.status === 403) && deviceId) await cmd(undefined);
    else throw err;
  }
}

async function cycleRepeat() {
  if (!state) return;
  const next = REPEAT_MODES[(state.repeat_mode + 1) % 3];
  const r = state.restrictions;
  const blocked = next === 'track' ? r?.disallow_toggling_repeat_track_reasons : r?.disallow_toggling_repeat_context_reasons;
  if (blocked?.length) return toast(`Repeat isn't available ${explain(blocked)}.`);
  try {
    await onActiveDevice((d) => spotify.setRepeat(next, d));
  } catch (err) {
    console.warn('[repeat]', err);
    toast(`Could not change repeat (${apiErrorText(err) || 'network'}).`);
  }
}

async function toggleShuffle() {
  if (!state) return;
  const blocked = state.restrictions?.disallow_toggling_shuffle_reasons;
  if (blocked?.length) return toast(`Shuffle isn't available ${explain(blocked)}.`);
  try {
    await onActiveDevice((d) => spotify.setShuffle(!state!.shuffle, d));
  } catch (err) {
    console.warn('[shuffle]', err);
    toast(`Could not change shuffle (${apiErrorText(err) || 'network'}).`);
  }
}

async function toggleLike() {
  if (!currentUri) return;
  const uri = currentUri;
  const uris = libraryUris;
  const want = !liked;
  setLiked(want); // optimistic
  if (want) unlikedHere.delete(uri);
  else unlikedHere.add(uri);
  try {
    await (want ? spotify.save(uris[0]) : spotify.unsave(uris));
    toast(want ? 'Added to Liked Songs' : 'Removed from Liked Songs');
  } catch (err) {
    console.warn('[like] update failed', err);
    if (currentUri === uri) setLiked(!want);
    const status = err instanceof ApiError ? ` (error ${err.status})` : '';
    toast(`Could not update Liked Songs${status}.`);
  }
}

// ---------- Long titles scroll through ----------
const TITLE_EVERY_MS = 12_000;
let titleTimer = 0;

function scrollTitleOnce() {
  const box = el.title.parentElement as HTMLElement;
  const overflow = el.title.scrollWidth - box.clientWidth;
  box.classList.toggle('overflowing', overflow > 2);
  if (overflow <= 2 || reducedMotion || screens.player.hidden) return;
  const pxPerSec = 40;
  const travel = (overflow / pxPerSec) * 1000;
  const hold = 1200;
  const back = travel / 2;
  const total = hold + travel + hold + back;
  const at = (ms: number) => Math.min(1, Math.max(0, ms / total));
  const shift = `translateX(${-overflow - 12}px)`;
  el.title.animate(
    [
      { transform: 'translateX(0)', offset: 0 },
      { transform: 'translateX(0)', offset: at(hold) },
      { transform: shift, offset: at(hold + travel) },
      { transform: shift, offset: at(hold + travel + hold) },
      { transform: 'translateX(0)', offset: 1 },
    ],
    { duration: total, easing: 'ease-in-out' },
  );
  // Left-edge fade: grows in as the text starts moving, fades out as it comes home.
  const ramp = Math.min(400, travel / 3, back / 2);
  box.animate(
    [
      { '--fade-l': '0%', offset: 0 },
      { '--fade-l': '0%', offset: at(hold) },
      { '--fade-l': '7%', offset: at(hold + ramp) },
      { '--fade-l': '7%', offset: at(total - ramp) },
      { '--fade-l': '0%', offset: 1 },
    ] as Keyframe[],
    { duration: total, easing: 'linear' },
  );
}

/** On a new song: scroll once after a moment, then every 12 s. */
function scheduleTitleScroll() {
  el.title.getAnimations().forEach((a) => a.cancel());
  (el.title.parentElement as HTMLElement).getAnimations().forEach((a) => a.cancel());
  clearInterval(titleTimer);
  window.setTimeout(scrollTitleOnce, 1500);
  titleTimer = window.setInterval(scrollTitleOnce, TITLE_EVERY_MS);
}
window.addEventListener('resize', () => {
  const box = el.title.parentElement as HTMLElement;
  box.classList.toggle('overflowing', el.title.scrollWidth - box.clientWidth > 2);
});

function toLogin(message?: string) {
  player?.disconnect();
  player = null;
  logout();
  el.loginText.textContent = message ?? 'Your Spotify, on a spinning disc.';
  show('login');
}

function wire() {
  el.btnLogin.addEventListener('click', () => void login());
  el.btnLogout.addEventListener('click', () => {
    openMenu(false);
    toLogin();
  });

  el.btnStart.addEventListener('click', async () => {
    primeKeepAlive();
    if (!player) return;
    await player.activateElement(); // unlocks audio on browsers that need a user gesture
    show('player');
    await bringPlaybackHere(false);
  });

  el.disc.addEventListener('click', () => void togglePlay());
  el.btnPlay.addEventListener('click', () => void togglePlay());
  el.btnPrev.addEventListener('click', () => void ctl.previous());
  el.btnNext.addEventListener('click', () => void ctl.next());
  el.btnShuffle.addEventListener('click', () => void toggleShuffle());
  el.btnRepeat.addEventListener('click', () => void cycleRepeat());
  el.btnLike.addEventListener('click', () => void toggleLike());
  el.btnHere.addEventListener('click', () => {
    if (mode === 'remote') location.href = 'spotify:';
    else void bringPlaybackHere(true);
  });

  el.seek.addEventListener('input', () => {
    seeking = true;
    const ratio = Number(el.seek.value) / 1000;
    el.seek.style.setProperty('--pct', `${(ratio * 100).toFixed(2)}%`);
    if (state) el.tElapsed.textContent = fmt(ratio * state.duration);
  });
  el.seek.addEventListener('change', async () => {
    if (state && ctl.ready()) await ctl.seek(Math.round((Number(el.seek.value) / 1000) * state.duration));
    seeking = false;
  });

  // Keyboard: Space = play/pause, ←/→ = previous/next (when nothing else has focus).
  window.addEventListener('keydown', (e) => {
    if (screens.player.hidden) return;
    const t = e.target as HTMLElement;
    if (t !== document.body) return;
    if (e.code === 'Space') {
      e.preventDefault();
      void togglePlay();
    } else if (e.code === 'ArrowRight') void ctl.next();
    else if (e.code === 'ArrowLeft') void ctl.previous();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void refreshLiked();
      return;
    }
    // Leaving the page: finish any disc change right now and let the music play,
    // because animations (and the timers waiting on them) stop in hidden tabs.
    el.disc.getAnimations().forEach((a) => a.finish());
    void releaseHold();
  });

  if ('mediaSession' in navigator) {
    const ms = navigator.mediaSession;
    const on = (action: MediaSessionAction, fn: MediaSessionActionHandler) => {
      try {
        ms.setActionHandler(action, fn);
      } catch {
        /* action not supported by this browser */
      }
    };
    const seekBy = (sec: number) => {
      if (!state || !ctl.ready()) return;
      void ctl.seek(Math.max(0, Math.min(state.duration - 1000, currentPos() + sec * 1000)));
    };
    on('play', () => {
      if (!state) void bringPlaybackHere(true);
      else void ctl.resume();
    });
    on('pause', () => {
      userPausedAt = performance.now();
      void ctl.pause();
    });
    on('stop', () => {
      userPausedAt = performance.now();
      void ctl.pause();
    });
    on('nexttrack', () => void ctl.next());
    on('previoustrack', () => void ctl.previous());
    on('seekbackward', (d) => seekBy(-(d.seekOffset ?? 10)));
    on('seekforward', (d) => seekBy(d.seekOffset ?? 10));
    on('seekto', (d) => {
      if (ctl.ready() && d.seekTime != null) void ctl.seek(Math.round(d.seekTime * 1000));
    });
  }
}

// ---------- Settings menu ----------
function openMenu(open: boolean) {
  el.menu.hidden = !open;
  el.btnMenu.setAttribute('aria-expanded', String(open));
  if (open) {
    el.btnFullscreen.textContent = isFullscreen() ? 'Exit full screen' : 'Full screen';
    (mode === 'here' ? el.modeHere : el.modeRemote).focus();
  }
}

function wireMenu() {
  el.modeHere.setAttribute('aria-checked', String(mode === 'here'));
  el.modeRemote.setAttribute('aria-checked', String(mode === 'remote'));
  el.modeHint.textContent =
    mode === 'remote'
      ? 'The Spotify app plays (keeps going in the background); Disc Player shows and controls it.'
      : 'Plays in this browser. On phones it may stop in the background.';
  el.modeHere.addEventListener('click', () => mode !== 'here' && setMode('here'));
  el.modeRemote.addEventListener('click', () => mode !== 'remote' && setMode('remote'));

  el.btnMenu.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu(el.menu.hidden);
  });
  document.addEventListener('click', (e) => {
    if (!el.menu.hidden && !el.menu.contains(e.target as Node)) openMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (!el.menu.hidden) openMenu(false);
    if (!el.library.hidden) openLibrary(false);
    if (!el.devices.hidden) openDevices(false);
    if (!el.queue.hidden) openQueue(false);
  });

  // Keep screen on
  el.rowWake.hidden = !wakeLockSupported();
  el.toggleWake.checked = savedKeepOn();
  if (el.toggleWake.checked) void setKeepOn(true);
  el.toggleWake.addEventListener('change', () => void setKeepOn(el.toggleWake.checked));

  // Full screen (not available on iPhone)
  el.btnFullscreen.hidden = !fullscreenSupported();
  el.btnFullscreen.addEventListener('click', () => {
    openMenu(false);
    void toggleFullscreen();
  });
}

// ---------- Device picker (Spotify app mode) ----------
const DEVICE_ICON: Record<string, string> = {
  Smartphone: '<rect x="7" y="2" width="10" height="20" rx="2"/><path d="M11 18h2"/>',
  Computer: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  TV: '<rect x="2" y="5" width="20" height="13" rx="2"/><path d="M8 21h8"/>',
  Speaker: '<rect x="6" y="2" width="12" height="20" rx="2"/><circle cx="12" cy="14" r="3"/><path d="M12 6h.01"/>',
};

function openDevices(open: boolean) {
  el.devices.hidden = !open;
  el.sheetBackdrop.hidden = !open;
  if (open) {
    el.btnDevicesClose.focus();
    void loadDevices();
  } else el.deviceBtn.focus();
}

async function loadDevices() {
  el.devicesStatus.textContent = 'Looking for devices…';
  el.devicesList.replaceChildren();
  let devices: Device[] = [];
  try {
    devices = await listDevices();
  } catch (err) {
    el.devicesStatus.textContent = `Could not list devices (${apiErrorText(err) || 'network'}).`;
    return;
  }
  el.devicesStatus.textContent = devices.length
    ? ''
    : 'No devices found. Open the Spotify app on this phone (or another device), then try again.';
  const current = remoteDevice?.id ?? savedDeviceId();
  el.devicesList.replaceChildren(
    ...devices.map((d) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'device-row';
      b.setAttribute('aria-current', String(d.id === current));
      const icon = document.createElement('span');
      icon.className = 'device-icon';
      icon.innerHTML = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${DEVICE_ICON[d.type] ?? DEVICE_ICON.Speaker}</svg>`;
      const name = document.createElement('span');
      name.className = 'device-name';
      name.textContent = d.name;
      const sub = document.createElement('span');
      sub.className = 'device-sub';
      sub.textContent = d.id === current ? 'Playing here' : d.type;
      name.append(sub);
      b.append(icon, name);
      b.addEventListener('click', () => void chooseDevice(d));
      li.append(b);
      return li;
    }),
  );
}

async function chooseDevice(d: Device) {
  saveDeviceId(d.id);
  openDevices(false);
  try {
    await remote.transfer(d.id, !!state && !state.paused);
    toast(`Playing on ${d.name}`);
    pollSoon();
  } catch (err) {
    toast(`Could not switch to ${d.name} (${apiErrorText(err) || 'network'}).`);
  }
}

// ---------- Back of the CD case: album + tracklist ----------
let caseAlbum: Album | null = null;
type View = 'cd' | 'jacket' | 'back';
const VIEW_KEY = 'disc.view';
let view: View = 'cd';
const isFlipped = () => view === 'back';

/** The view chosen last time (the OBS overlay always shows the disc). */
function applySavedView() {
  if (overlay) return setView('cd', false);
  let saved: View = 'cd';
  try {
    const v = localStorage.getItem(VIEW_KEY);
    if (v === 'jacket' || v === 'back') saved = v;
  } catch {
    /* ignore */
  }
  setView(saved, false);
}

function setView(v: View, remember = true) {
  view = v;
  el.discFlip.classList.toggle('flipped', v === 'back');
  el.discFlip.classList.toggle('view-jacket', v === 'jacket');
  el.backFace.inert = v !== 'back';
  el.disc.inert = v !== 'cd';
  for (const b of el.viewButtons) b.setAttribute('aria-checked', String(b.dataset.view === v));
  if (remember) {
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      /* ignore */
    }
  }
  if (v === 'back') void showCase();
}

async function showCase() {
  const t = state?.track_window.current_track;
  if (!t) {
    caseAlbum = null;
    el.caseTitle.textContent = 'No disc';
    el.caseSub.textContent = '';
    el.caseStatus.textContent = 'Nothing is playing.';
    el.caseTracks.replaceChildren();
    return;
  }
  if (caseAlbum?.uri === t.album.uri) return markCurrentTrack();
  el.caseTitle.textContent = t.album.name;
  el.caseSub.textContent = t.artists.map((a) => a.name).join(', ');
  el.caseSpineL.textContent = el.caseSpineR.textContent = `${t.artists[0]?.name ?? ''} — ${t.album.name}`;
  el.caseStatus.textContent = 'Loading tracklist…';
  el.caseTracks.replaceChildren();
  try {
    const album = await fetchAlbum(t.album.uri);
    if (state?.track_window.current_track?.album.uri !== album.uri) return; // moved on meanwhile
    caseAlbum = album;
    renderCase(album);
  } catch (err) {
    console.warn('[album]', err);
    el.caseStatus.textContent = `Could not load the tracklist (${apiErrorText(err) || 'network'}).`;
  }
}

function renderCase(album: Album) {
  const year = album.release_date?.slice(0, 4);
  const artists = album.artists.map((a) => a.name).join(', ');
  el.caseTitle.textContent = album.name;
  el.caseSub.textContent = [artists, year].filter(Boolean).join(' · ');
  el.caseSpineL.textContent = el.caseSpineR.textContent = `${album.artists[0]?.name ?? ''} — ${album.name}`;
  el.caseStatus.textContent = album.tracks.length ? '' : 'No tracks.';
  const multiDisc = album.tracks.some((t) => t.disc_number > 1);
  el.caseTracks.replaceChildren(
    ...album.tracks.map((tr) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'case-track';
      b.dataset.uri = tr.uri;
      if (tr.linked_from?.uri) b.dataset.linked = tr.linked_from.uri;
      const n = document.createElement('span');
      n.className = 'n';
      n.textContent = multiDisc ? `${tr.disc_number}.${tr.track_number}` : String(tr.track_number);
      const title = document.createElement('span');
      title.className = 't';
      title.textContent = tr.name;
      const d = document.createElement('span');
      d.className = 'd';
      d.textContent = fmt(tr.duration_ms);
      b.append(n, title, d);
      b.setAttribute('aria-label', `Play ${tr.name}`);
      b.addEventListener('click', () => void playFromAlbum(album, tr.uri));
      li.append(b);
      return li;
    }),
  );
  markCurrentTrack();
}

function markCurrentTrack() {
  const cur = state?.track_window.current_track;
  const uris = new Set([cur?.uri, cur?.linked_from?.uri].filter(Boolean));
  let currentEl: HTMLElement | null = null;
  for (const b of el.caseTracks.querySelectorAll<HTMLElement>('.case-track')) {
    const on = uris.has(b.dataset.uri) || (!!b.dataset.linked && uris.has(b.dataset.linked));
    b.setAttribute('aria-current', String(on));
    if (on) currentEl = b;
  }
  currentEl?.scrollIntoView({ block: 'nearest' });
}

async function playFromAlbum(album: Album, trackUri: string) {
  if (mode === 'here') primeKeepAlive();
  try {
    const device = await targetDevice();
    if (!device) return toast(mode === 'remote' ? 'Open the Spotify app on this phone first.' : 'The player is not ready yet.');
    await remote.playContext(album.uri, device, trackUri);
    if (mode === 'remote') pollSoon();
  } catch (err) {
    toast(`Could not play that track (${apiErrorText(err) || 'network'}).`);
  }
}

// ---------- Up next ----------
function openQueue(open: boolean) {
  el.queue.hidden = !open;
  el.sheetBackdrop.hidden = !open;
  if (open) {
    el.btnQueueClose.focus();
    void loadQueue();
  } else el.btnQueue.focus();
}

function queueRow(item: QueueItem, now = false) {
  const li = document.createElement('li');
  li.className = `queue-row${now ? ' now' : ''}`;
  const thumb = document.createElement('span');
  thumb.className = 'queue-thumb';
  const imgs = item.album?.images ?? item.images ?? [];
  const img = [...imgs].sort((a, b) => (a.width ?? 999) - (b.width ?? 999))[0];
  if (img) thumb.style.backgroundImage = `url("${img.url}")`;
  const text = document.createElement('span');
  text.className = 'queue-text';
  const title = document.createElement('span');
  title.className = 'queue-title';
  title.textContent = item.name;
  const artist = document.createElement('span');
  artist.className = 'queue-artist';
  artist.textContent = item.artists?.map((a) => a.name).join(', ') ?? item.show?.name ?? '';
  text.append(title, artist);
  li.append(thumb, text);
  return li;
}

async function loadQueue() {
  el.queueStatus.textContent = el.queueList.childElementCount ? '' : 'Loading…';
  try {
    const { now, next } = await fetchQueue();
    const rows: HTMLElement[] = [];
    if (now) {
      const label = document.createElement('li');
      label.className = 'queue-label';
      label.textContent = 'Now playing';
      rows.push(label, queueRow(now, true));
    }
    if (next.length) {
      const label = document.createElement('li');
      label.className = 'queue-label';
      label.textContent = 'Next';
      rows.push(label, ...next.map((i) => queueRow(i)));
    }
    el.queueList.replaceChildren(...rows);
    el.queueStatus.textContent = next.length ? '' : now ? 'Nothing queued after this song.' : 'Nothing is playing.';
  } catch (err) {
    el.queueStatus.textContent = `Could not load the queue (${apiErrorText(err) || 'network'}).`;
  }
}

// ---------- Volume ----------
let volumeTouchedAt = 0;
let volumeTimer = 0;

function paintVolume(percent: number) {
  el.volume.value = String(Math.round(percent));
  el.volume.style.setProperty('--pct', `${Math.round(percent)}%`);
}

/** Spotify app mode: follow the device's volume (unless the slider was just moved). */
function syncRemoteVolume() {
  const d = remoteDevice;
  const supported = !!d && d.supports_volume !== false && d.volume_percent != null;
  el.volumeRow.hidden = !supported;
  if (supported && performance.now() - volumeTouchedAt > 2500) paintVolume(d!.volume_percent!);
}

function wireVolume() {
  if (mode === 'here') paintVolume(VOLUME * 100);
  else el.volumeRow.hidden = true; // shown once we know the device supports it
  el.volume.addEventListener('input', () => {
    const v = Number(el.volume.value);
    volumeTouchedAt = performance.now();
    paintVolume(v);
    if (mode === 'here') {
      VOLUME = Math.max(0.01, v / 100);
      try {
        localStorage.setItem(VOLUME_KEY, String(VOLUME));
      } catch {
        /* ignore */
      }
      if (!hold) void player?.setVolume(VOLUME);
      return;
    }
    // Remote: at most ~4 requests a second while dragging.
    if (volumeTimer) return;
    volumeTimer = window.setTimeout(() => {
      volumeTimer = 0;
      void remote.setVolume(Number(el.volume.value), remoteDevice?.id).catch((err) => {
        toast(`Could not change the volume (${apiErrorText(err) || 'network'}).`);
      });
    }, 250);
  });
}

function wireCaseAndQueue() {
  for (const b of el.viewButtons) b.addEventListener('click', () => setView(b.dataset.view as View));
  el.btnBackSwitch.addEventListener('click', () => {
    const list = el.backFace.classList.toggle('show-list');
    el.btnBackSwitch.textContent = list ? 'Back cover' : 'Tracklist';
  });
  el.backScan.addEventListener('error', () => applyBack(undefined)); // broken scan: show the tracklist
  el.backFace.inert = true;
  el.btnQueue.addEventListener('click', () => openQueue(true));
  el.btnQueueClose.addEventListener('click', () => openQueue(false));
  el.sheetBackdrop.addEventListener('click', () => !el.queue.hidden && openQueue(false));
}

function wireDevices() {
  el.deviceBtn.disabled = mode !== 'remote';
  el.deviceBtn.addEventListener('click', () => openDevices(true));
  el.btnDevicesClose.addEventListener('click', () => openDevices(false));
  el.sheetBackdrop.addEventListener('click', () => !el.devices.hidden && openDevices(false));
}

// ---------- Playlist picker ----------
let playlists: Playlist[] | null = null;
let recentMixes: RecentContext[] = [];
let recentNeedsScope = false;
const DJ_URI = 'spotify:playlist:37i9dQZF1EYkqdzj48dyYq';
let playlistsAt = 0;

function openLibrary(open: boolean) {
  el.library.hidden = !open;
  el.sheetBackdrop.hidden = !open;
  if (open) {
    el.btnLibraryClose.focus();
    void loadPlaylists();
  } else el.btnLibrary.focus();
}

async function loadPlaylists() {
  if (playlists && performance.now() - playlistsAt < 5 * 60_000) return renderPlaylists();
  el.libraryStatus.textContent = 'Loading…';
  el.libraryGrid.replaceChildren();
  try {
    const recent = fetchRecentPlaylistContexts().catch((err) => {
      recentNeedsScope = err instanceof ApiError && err.status === 403 && /scope/i.test(err.message);
      console.warn('[recent]', err);
      return [] as RecentContext[];
    });
    playlists = await fetchPlaylists();
    // Recently played playlists that aren't in the user's own list are Spotify's
    // mixes (Daily Mix, Discover Weekly…), which Spotify doesn't let us name.
    const own = new Set(playlists.map((p) => p.uri));
    recentMixes = (await recent).filter((r) => !own.has(r.uri) && r.uri !== DJ_URI && r.uri !== likedContextUri);
    playlistsAt = performance.now();
    renderPlaylists();
  } catch (err) {
    console.warn('[playlists]', err);
    // Logged in before the app asked for playlist access: log in again to grant it.
    if (err instanceof ApiError && err.status === 403 && /scope/i.test(err.message)) {
      el.libraryStatus.textContent = 'Disc Player needs permission to see your playlists. ';
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pill small';
      b.textContent = 'Reconnect Spotify';
      b.addEventListener('click', () => void login());
      el.libraryStatus.append(b);
      return;
    }
    el.libraryStatus.textContent = `Could not load your playlists (${apiErrorText(err) || 'network'}).`;
  }
}

function sectionLabel(text: string) {
  const li = document.createElement('li');
  li.className = 'grid-label';
  li.textContent = text;
  return li;
}

function tile(opts: { name: string; meta: string; cover?: string; coverClass?: string; coverText?: string; onPlay: () => void }) {
  const li = document.createElement('li');
  const b = document.createElement('button');
  b.className = 'playlist';
  b.type = 'button';
  const cover = document.createElement('span');
  cover.className = `playlist-cover${opts.coverClass ? ` ${opts.coverClass}` : ''}`;
  if (opts.cover) cover.style.backgroundImage = `url("${opts.cover}")`;
  if (opts.coverText) cover.innerHTML = opts.coverText;
  const name = document.createElement('span');
  name.className = 'playlist-name';
  name.textContent = opts.name;
  const meta = document.createElement('span');
  meta.className = 'playlist-meta';
  meta.textContent = opts.meta;
  b.append(cover, name, meta);
  b.setAttribute('aria-label', `Play ${opts.name}`);
  b.addEventListener('click', opts.onPlay);
  li.append(b);
  return li;
}

function renderPlaylists() {
  const list = playlists ?? [];
  el.libraryStatus.textContent = '';
  const rows: HTMLElement[] = [];

  rows.push(
    tile({
      name: 'Liked Songs',
      meta: 'Your library',
      coverClass: 'cover-liked',
      coverText: '<svg viewBox="0 0 24 24" width="42%" height="42%" fill="currentColor" aria-hidden="true"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1-1.1a5.5 5.5 0 0 0-7.8 7.8l1 1.1L12 21l7.8-7.5 1-1.1a5.5 5.5 0 0 0 0-7.8z"/></svg>',
      onPlay: () => void playLikedSongs(),
    }),
    tile({
      name: 'DJ',
      meta: 'Spotify DJ',
      coverClass: 'cover-dj',
      coverText: '<span>DJ</span>',
      onPlay: () => void playUri(DJ_URI, 'DJ'),
    }),
  );

  if (recentMixes.length || recentNeedsScope) {
    rows.push(sectionLabel('Recently played mixes'));
    if (recentNeedsScope) {
      const li = document.createElement('li');
      li.className = 'grid-note';
      li.textContent = 'Disc Player needs permission to see what you played recently. ';
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pill small';
      b.textContent = 'Reconnect Spotify';
      b.addEventListener('click', () => void login());
      li.append(b);
      rows.push(li);
    }
    for (const m of recentMixes) {
      rows.push(
        tile({
          name: 'Spotify mix',
          meta: `Last played: ${m.lastSong} — ${m.lastArtist}`,
          cover: m.cover,
          coverClass: 'cover-mix',
          onPlay: () => void playUri(m.uri, 'this mix'),
        }),
      );
    }
  }

  rows.push(sectionLabel('Your playlists'));
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'grid-note';
    li.textContent = 'No playlists yet.';
    rows.push(li);
  }
  for (const p of list) {
    const img = (p.images ?? []).slice().sort((a, c) => (a.width ?? 999) - (c.width ?? 999)).find((i) => (i.width ?? 300) >= 200) ?? p.images?.[0];
    const total = p.items?.total ?? p.tracks?.total;
    rows.push(
      tile({
        name: p.name,
        meta: total != null ? `${total} songs` : (p.owner?.display_name ?? ''),
        cover: img?.url,
        onPlay: () => void playPlaylist(p),
      }),
    );
  }
  el.libraryGrid.replaceChildren(...rows);
}

/** Start any context (playlist, album, collection) on the current device. */
async function playUri(uri: string, label: string): Promise<boolean> {
  openLibrary(false);
  if (mode === 'here') primeKeepAlive();
  try {
    const device = await targetDevice();
    if (!device) {
      toast(mode === 'remote' ? 'Open the Spotify app on this phone first, then pick again.' : 'The player is not ready yet.');
      return false;
    }
    await remote.playContext(uri, device);
    toast(`Playing ${label}`);
    if (mode === 'remote') pollSoon();
    return true;
  } catch (err) {
    console.warn('[play]', uri, err);
    toast(`Could not start ${label} (${apiErrorText(err) || 'network'}).`);
    return false;
  }
}

/** Liked Songs: start the collection, and learn which address Spotify reports for it. */
async function playLikedSongs() {
  try {
    const id = await fetchMyId();
    learnLikedUntil = performance.now() + 20_000;
    const ok = await playUri(`spotify:user:${id}:collection`, 'Liked Songs');
    if (!ok && likedContextUri) await playUri(likedContextUri, 'Liked Songs');
  } catch (err) {
    if (likedContextUri) await playUri(likedContextUri, 'Liked Songs');
    else toast(`Could not start Liked Songs (${apiErrorText(err) || 'network'}).`);
  }
}

async function playPlaylist(p: Playlist) {
  openLibrary(false);
  if (mode === 'here') {
    primeKeepAlive();
  }
  try {
    const device = await targetDevice();
    if (!device) {
      toast(mode === 'remote' ? 'Open the Spotify app on this phone first, then pick again.' : 'The player is not ready yet.');
      return;
    }
    await remote.playContext(p.uri, device);
    toast(`Playing ${p.name}`);
    if (mode === 'remote') pollSoon();
  } catch (err) {
    console.warn('[play playlist]', err);
    toast(`Could not start ${p.name} (${apiErrorText(err) || 'network'}).`);
  }
}

function wireLibrary() {
  el.btnLibrary.addEventListener('click', () => openLibrary(true));
  el.btnLibraryClose.addEventListener('click', () => openLibrary(false));
  el.sheetBackdrop.addEventListener('click', () => !el.library.hidden && openLibrary(false));
}

// ---------- Boot ----------
async function init() {
  wire();
  wireMenu();
  wireLibrary();
  wireDevices();
  wireCaseAndQueue();
  wireVolume();
  requestAnimationFrame(tick);

  if (!hasClientId()) {
    el.loginText.innerHTML = 'Add your Spotify Client ID to <code>.env.local</code>, then restart the dev server.';
    el.btnLogin.disabled = true;
    show('login');
    return;
  }

  try {
    const err = await handleRedirect();
    if (err) toast(err);
  } catch (e) {
    console.error(e);
    toast('Login failed. Check the redirect URI in your Spotify app settings.');
  }

  overlay = overlayParam();
  if (overlay) {
    mode = 'remote'; // read-only: show what's playing anywhere on the account
    document.documentElement.classList.add('overlay');
    const q = new URLSearchParams(location.search);
    if (q.get('shadow') === '0') document.documentElement.classList.add('no-shadow');
  }
  applySavedView();

  if (!isLoggedIn()) {
    show('login');
    return;
  }
  if (mode === 'remote') startRemote();
  else await startSdk();
}

void init();

// Installable app (PWA): register the service worker in production builds only.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch((err) => console.warn('[sw]', err));
  });
}
