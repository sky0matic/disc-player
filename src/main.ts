import './style.css';
import { getAccessToken, handleRedirect, hasClientId, isLoggedIn, login, logout } from './auth';
import { ApiError, apiErrorText, spotify } from './api';
import { extractPalette } from './color';
import type { Action, CdPlayer3D, LcdState, Phase } from './cdplayer3d';
import { sfxSpinUp, unlockSfx } from './sfx';
import { keepAlive, primeKeepAlive, reclaimMediaSession } from './media';
import { type Device, type Playlist, fetchPlaylists, fetchRemoteState, listDevices, remote } from './remote';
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
  // CD player variant
  btnView: $<HTMLButtonElement>('btn-view'),
  dm3d: $('dm3d'),
  lcdStatus: $('lcd-status'),
  lcdText: $('lcd-text'),
  lcdTime: $('lcd-time'),
  lcdShuf: $('lcd-shuf'),
  lcdRep: $('lcd-rep'),
  lcdLike: $('lcd-like'),
  dmShuffle: $<HTMLButtonElement>('dm-shuffle'),
  dmPrev: $<HTMLButtonElement>('dm-prev'),
  dmPlay: $<HTMLButtonElement>('dm-play'),
  dmNext: $<HTMLButtonElement>('dm-next'),
  dmRepeat: $<HTMLButtonElement>('dm-repeat'),
  dmLike: $<HTMLButtonElement>('dm-like'),
};

function setLcdText(text: string) {
  el.lcdText.textContent = text;
}

function show(name: keyof typeof screens) {
  for (const [k, s] of Object.entries(screens)) s.hidden = k !== name;
}

let toastTimer = 0;
function toast(msg: string) {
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
const VOLUME = 0.8;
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
const mode: Mode = savedMode();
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
      onState(r.state);
    } catch (err) {
      console.warn('[remote]', err);
    } finally {
      polling = false;
    }
  }
  // Check again soon, and right when the current song should end.
  let next = 1500;
  if (state && !state.paused) next = Math.min(next, Math.max(300, state.duration - currentPos() + 300));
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

  if (!s) {
    screens.player.classList.remove('playing');
    setAway(true);
    if (!currentUri) {
      el.title.textContent = mode === 'remote' ? 'Nothing playing' : 'Nothing playing here';
      if (mode === 'remote') {
        el.artist.textContent = 'Pick a playlist, or start something in the Spotify app.';
        el.album.textContent = '';
        setLcdText('Pick a playlist or open Spotify');
      } else {
        el.artist.textContent = 'Start something in any Spotify app and pick “Disc Player”,';
        el.album.textContent = 'or tap “Play here” to resume.';
        setLcdText('Open Spotify and pick Disc Player');
      }
    }
    el.lcdStatus.textContent = 'NO DISC';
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
  el.dmShuffle.setAttribute('aria-pressed', String(s.shuffle));
  el.dmRepeat.setAttribute('aria-pressed', String(s.repeat_mode !== 0));
  el.dmRepeat.setAttribute('aria-label', REPEAT_LABELS[s.repeat_mode]);
  el.lcdShuf.classList.toggle('on', s.shuffle);
  el.lcdRep.classList.toggle('on', s.repeat_mode !== 0);
  el.lcdRep.textContent = s.repeat_mode === 2 ? 'REP1' : 'REP';
  el.tDuration.textContent = fmt(s.duration);

  const t = s.track_window.current_track;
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
  el.dmPlay.setAttribute('aria-label', label);
  if (state) el.lcdStatus.textContent = playing ? 'PLAY' : 'PAUSE';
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
function setDiscArt(url: string) {
  if (url === discArtUrl) return;
  discArtUrl = url;
  void cd3d?.setArt(url);
  const back = el.discArts[artFront ^ 1];
  const front = el.discArts[artFront];
  back.style.backgroundImage = `url("${url}")`;
  // Let the browser paint the hidden layer first (two frames), then cross-fade.
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (discArtUrl !== url) return;
      back.classList.remove('standby');
      front.classList.add('standby');
      artFront ^= 1;
    }),
  );
}

let swapping = false;
let readingDisc = false; // LCD shows READING while the disc is changed
let pendingArt = '';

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
  readingDisc = true;
  userPausedAt = performance.now();
  void ctl.setVolume(0);
  void ctl.pause();
  clearTimeout(holdSafety);
  holdSafety = window.setTimeout(() => void releaseHold(), 8000); // never get stuck silent
}

async function releaseHold(spinUp = false) {
  const h = hold;
  if (!h || !ctl.ready()) return;
  hold = null;
  clearTimeout(holdSafety);
  if (h.wasPlaying) {
    if (spinUp) {
      sfxSpinUp();
      await new Promise((r) => setTimeout(r, 450)); // motor spins up, laser finds track 1
    }
    await ctl.seek(0);
    await ctl.resume();
    await new Promise((r) => setTimeout(r, 120)); // let any old buffered audio drain
  }
  await ctl.setVolume(VOLUME);
  readingDisc = false;
}

/** Put a new album on the disc; with a little disc-change animation when the album changed. */
async function changeDisc(url: string, animate: boolean) {
  pendingArt = url;
  if (swapping) return; // the running swap picks up pendingArt and releases the hold
  if (!animate || reducedMotion || screens.player.hidden || document.visibilityState !== 'visible') {
    setDiscArt(url);
    await releaseHold();
    return;
  }
  swapping = true;
  const inCdPlayer = screens.player.classList.contains('variant-discman');
  try {
    if (inCdPlayer) await swapInCdPlayer();
    else await swapOnDisc();
  } finally {
    swapping = false;
    setDiscArt(pendingArt);
  }
  await releaseHold(inCdPlayer);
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
    { duration: 380, easing: 'cubic-bezier(0.5, 0, 0.75, 0)', fill: 'forwards' },
  ).finished;
  setDiscArt(pendingArt);
  await d.animate(
    [
      { transform: 'translateX(-70vw) rotate(-200deg)', opacity: 0 },
      { transform: 'translateX(0) rotate(0deg)', opacity: 1 },
    ],
    { duration: 560, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1)' },
  ).finished;
  d.getAnimations().forEach((a) => a.cancel());
}

/** CD player view: lid opens, old CD out, new CD in, lid closes (3D). */
async function swapInCdPlayer() {
  if (!cd3d) return setDiscArt(pendingArt);
  await cd3d.swapDisc(() => setDiscArt(pendingArt));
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
  currentUri = t.uri;
  const artists = t.artists.map((a) => a.name).join(', ');
  el.title.textContent = t.name;
  scheduleTitleScroll();
  el.artist.textContent = artists;
  el.album.textContent = t.album.name;
  el.context.textContent = s.context?.metadata?.name ? `Playing from ${s.context.metadata.name}` : 'Now playing';
  document.title = `${t.name} · ${artists}`;
  setLcdText(`${t.name} · ${artists} · ${t.album.name}`);
  updateMediaMetadata(t, artists);

  const images = [...t.album.images].sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const large = images[0]?.url;
  const small = images[images.length - 1]?.url;

  // Load + decode the cover and work out the colours *before* touching the page,
  // so the swap is one cheap change instead of a decode in the middle of a frame.
  const [, palette] = await Promise.all([
    large ? preload(large) : Promise.resolve(),
    small ? extractPalette(small) : Promise.resolve(null),
  ]);
  if (currentUri !== t.uri) return; // skipped again while we were working

  if (large) void changeDisc(large, animate);
  else releaseHold();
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


  const original = t.linked_from?.uri;
  libraryUris = original && original !== t.uri ? [original, t.uri] : [t.uri];
  setLiked(false);
  await refreshLiked();
}

/** Ask Spotify whether the current song is in Liked Songs (one retry). */
async function refreshLiked() {
  const uri = currentUri;
  const uris = libraryUris;
  if (!uri) return;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const status = await spotify.savedStatus(uris);
      if (currentUri === uri) setLiked(status.some(Boolean));
      return;
    } catch (err) {
      console.warn('[like] could not check library', err);
      await new Promise((r) => setTimeout(r, 800));
    }
  }
}

function setLiked(v: boolean) {
  liked = v;
  el.btnLike.setAttribute('aria-pressed', String(v));
  el.btnLike.setAttribute('aria-label', v ? 'Remove from Liked Songs' : 'Save to Liked Songs');
  el.dmLike.setAttribute('aria-pressed', String(v));
  el.dmLike.setAttribute('aria-label', v ? 'Remove from Liked Songs' : 'Save to Liked Songs');
  el.lcdLike.classList.toggle('on', v);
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
  if (cd3d && anims[0]) {
    const t = Number(anims[0].currentTime ?? 0);
    cd3d.setAngle(((t % TURN_MS) / TURN_MS) * Math.PI * 2);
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
      el.lcdTime.textContent = fmt(pos);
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

// ---------- CD player variant ----------
type Variant = 'disc' | 'discman';
const VARIANT_KEY = 'disc.variant';

let cd3d: CdPlayer3D | null = null;
let cd3dLoading: Promise<void> | null = null;

function readLcd(): LcdState {
  const rep = state?.repeat_mode ?? 0;
  return {
    status: readingDisc ? 'READING' : (el.lcdStatus.textContent ?? ''),
    text: el.lcdText.textContent ?? '',
    time: el.lcdTime.textContent ?? '0:00',
    shuffle: state?.shuffle ?? false,
    repeat: rep === 2 ? 'one' : rep === 1 ? 'all' : 'off',
    like: liked,
  };
}

async function ensureCd3d() {
  if (cd3d) return;
  cd3dLoading ??= import('./cdplayer3d')
    .then(({ CdPlayer3D }) => {
      cd3d = new CdPlayer3D({ container: el.dm3d, onPress: on3dPress, read: readLcd });
      if (discArtUrl) void cd3d.setArt(discArtUrl);
      if (import.meta.env.DEV) (window as unknown as { __cd3d: CdPlayer3D }).__cd3d = cd3d;
    })
    .catch((err) => {
      console.error('[3d]', err);
      el.dm3d.innerHTML = '<p class="dm3d-msg">The 3D CD player needs WebGL, which this browser can\'t provide.</p>';
    });
  await cd3dLoading;
}

function setVariant(v: Variant) {
  screens.player.classList.toggle('variant-discman', v === 'discman');
  if (v === 'discman') void ensureCd3d().then(() => cd3d?.start());
  else cd3d?.stop();
  el.btnView.setAttribute('aria-label', v === 'discman' ? 'Switch to disc view' : 'Switch to CD player view');
  try {
    localStorage.setItem(VARIANT_KEY, v);
  } catch {
    /* private mode: just don't remember */
  }
}

function savedVariant(): Variant {
  try {
    return localStorage.getItem(VARIANT_KEY) === 'discman' ? 'discman' : 'disc';
  } catch {
    return 'disc';
  }
}

/** Like a real CD player: past the first 3 s, "previous" restarts the song. */
function previousLikeACdPlayer() {
  if (state && currentPos() > 3000) void ctl.seek(0);
  else void ctl.previous();
}

/** Tap = skip; press and hold = scan through the song (5 s every 250 ms). */
function scanController(direction: 1 | -1, onTap: () => void) {
  let holdTimer = 0;
  let scanTimer = 0;
  let scanning = false;
  let target = 0;
  return {
    down() {
      clearTimeout(holdTimer);
      holdTimer = window.setTimeout(() => {
        if (!state) return;
        scanning = true;
        target = currentPos();
        scanTimer = window.setInterval(() => {
          if (!state) return;
          target = Math.max(0, Math.min(state.duration - 1000, target + direction * 5000));
          el.lcdTime.textContent = fmt(target);
          if ('vibrate' in navigator) navigator.vibrate(4);
        }, 250);
      }, 450);
    },
    up(tapped = true) {
      clearTimeout(holdTimer);
      clearInterval(scanTimer);
      if (scanning) {
        scanning = false;
        if (state && ctl.ready()) void ctl.seek(Math.round(target));
      } else if (tapped) onTap();
    },
  };
}

const scanPrev = scanController(-1, previousLikeACdPlayer);
const scanNext = scanController(1, () => void ctl.next());

function on3dPress(action: Action, phase: Phase) {
  if (phase === 'down' && 'vibrate' in navigator) navigator.vibrate(8);
  if (action === 'prev' || action === 'next') {
    const c = action === 'prev' ? scanPrev : scanNext;
    if (phase === 'down') c.down();
    else c.up(phase === 'up');
    return;
  }
  if (phase !== 'up') return;
  if (action === 'play') void togglePlay();
  else if (action === 'shuffle') void toggleShuffle();
  else if (action === 'repeat') void cycleRepeat();
  else if (action === 'like') void toggleLike();
}

function wireCdPlayer() {
  el.btnView.addEventListener('click', () =>
    setVariant(screens.player.classList.contains('variant-discman') ? 'disc' : 'discman'),
  );
  el.dmPlay.addEventListener('click', () => void togglePlay());
  el.dmShuffle.addEventListener('click', () => void toggleShuffle());
  el.dmRepeat.addEventListener('click', () => void cycleRepeat());
  el.dmLike.addEventListener('click', () => void toggleLike());
  // Hidden buttons (keyboard / screen reader): a click is a tap.
  el.dmPrev.addEventListener('click', () => previousLikeACdPlayer());
  el.dmNext.addEventListener('click', () => void ctl.next());
  setVariant(savedVariant());
}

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

  window.addEventListener('pointerdown', unlockSfx, { once: true });
  el.btnStart.addEventListener('click', async () => {
    unlockSfx();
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
    cd3d?.finishTweens();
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
    on('previoustrack', () => previousLikeACdPlayer());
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

function wireDevices() {
  el.deviceBtn.disabled = mode !== 'remote';
  el.deviceBtn.addEventListener('click', () => openDevices(true));
  el.btnDevicesClose.addEventListener('click', () => openDevices(false));
  el.sheetBackdrop.addEventListener('click', () => !el.devices.hidden && openDevices(false));
}

// ---------- Playlist picker ----------
let playlists: Playlist[] | null = null;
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
    playlists = await fetchPlaylists();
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

function renderPlaylists() {
  const list = playlists ?? [];
  el.libraryStatus.textContent = list.length ? '' : 'No playlists yet.';
  el.libraryGrid.replaceChildren(
    ...list.map((p) => {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.className = 'playlist';
      b.type = 'button';
      const cover = document.createElement('span');
      cover.className = 'playlist-cover';
      const img = (p.images ?? []).slice().sort((a, c) => (a.width ?? 999) - (c.width ?? 999)).find((i) => (i.width ?? 300) >= 200) ?? p.images?.[0];
      if (img) cover.style.backgroundImage = `url("${img.url}")`;
      const name = document.createElement('span');
      name.className = 'playlist-name';
      name.textContent = p.name;
      const meta = document.createElement('span');
      meta.className = 'playlist-meta';
      const total = p.items?.total ?? p.tracks?.total;
      meta.textContent = total != null ? `${total} songs` : (p.owner?.display_name ?? '');
      b.append(cover, name, meta);
      b.setAttribute('aria-label', `Play ${p.name}`);
      b.addEventListener('click', () => void playPlaylist(p));
      li.append(b);
      return li;
    }),
  );
}

async function playPlaylist(p: Playlist) {
  openLibrary(false);
  if (mode === 'here') {
    primeKeepAlive();
    unlockSfx();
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
  wireCdPlayer();
  wireMenu();
  wireLibrary();
  wireDevices();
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
