// Keeps the app "the thing that's playing" as far as the phone is concerned.
//
// Spotify's Web Playback SDK plays audio inside its own hidden iframe, so the
// phone's media notification (and the browser's "this tab is playing audio, don't
// freeze it" logic) attaches to that iframe, not to our page. That makes the
// notification unreliable and lets the browser suspend the app in the background.
//
// The fix used by web music players: a silent, looping <audio> in our own page that
// plays and pauses with the music. Our page then owns the media session (our
// metadata, our buttons) and counts as playing audio while in the background.

let audio: HTMLAudioElement | null = null;

/** 10 s of silence as an 8 kHz, 8-bit mono WAV (Chrome only shows a media
 *  notification for media longer than 5 s). */
function silentWavUrl(seconds = 10, rate = 8000): string {
  const samples = seconds * rate;
  const buf = new ArrayBuffer(44 + samples);
  const v = new DataView(buf);
  const str = (o: number, s: string) => [...s].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate, true); // byte rate
  v.setUint16(32, 1, true); // block align
  v.setUint16(34, 8, true); // bits per sample
  str(36, 'data');
  v.setUint32(40, samples, true);
  new Uint8Array(buf, 44).fill(128); // 8-bit silence
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function element(): HTMLAudioElement {
  if (!audio) {
    audio = new Audio(silentWavUrl());
    audio.loop = true;
    audio.preload = 'auto';
    audio.setAttribute('playsinline', '');
    audio.volume = 1; // it's silence; a muted element wouldn't count as playing
  }
  return audio;
}

let wantPlaying = false;

/** Call inside a user gesture once (e.g. the Start button) so later play() calls are allowed. */
export function primeKeepAlive() {
  const a = element();
  void a
    .play()
    .then(() => {
      if (!wantPlaying) a.pause();
    })
    .catch(() => undefined);
}

/** Mirror the music's play/pause state. */
export function keepAlive(playing: boolean) {
  wantPlaying = playing;
  const a = element();
  if (playing) {
    if (a.paused) void a.play().catch(() => undefined);
  } else if (!a.paused) {
    a.pause();
  }
}

/**
 * Take the media notification back from Spotify's iframe. Whenever its player starts
 * audio (new song, resume) the phone gives the notification to that iframe, which only
 * shows a pause button. Restarting our silent track right after makes our page the most
 * recent player again, so the notification shows our song info, cover and controls.
 */
export function reclaimMediaSession(delay = 400) {
  window.setTimeout(() => {
    // Never in the background: pausing our track there can make the browser treat the
    // app as no longer playing (and stop or freeze it).
    if (!wantPlaying || !audio || document.visibilityState !== 'visible') return;
    audio.pause();
    window.setTimeout(() => {
      if (wantPlaying && audio) void audio.play().catch(() => undefined);
    }, 60);
  }, delay);
}
