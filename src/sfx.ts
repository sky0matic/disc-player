// Small synthesized sound effects for the CD player (Web Audio, no files).
// Each sound is built from filtered noise and simple oscillators so it stays tiny.

let ctx: AudioContext | null = null;
let master: GainNode | null = null;

function audio(): AudioContext | null {
  if (!ctx) {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = 0.55;
    master.connect(ctx.destination);
  }
  return ctx;
}

/**
 * Get a running audio context. iOS suspends or "interrupts" Web Audio when other
 * audio (Spotify's player) pauses or resumes; sounds scheduled then are lost, so
 * wake it first and wait for it.
 */
async function ready(): Promise<AudioContext | null> {
  const c = audio();
  if (!c) return null;
  if (c.state !== 'running') {
    await Promise.race([c.resume().catch(() => undefined), new Promise((r) => setTimeout(r, 250))]);
  }
  return c.state === 'running' ? c : null;
}

/** Run a sound once the context is awake (fire-and-forget). */
function play(fn: (c: AudioContext) => void) {
  void ready().then((c) => {
    if (c) fn(c);
  });
}

/** Call from a user gesture once, so the browser lets us play sounds later. */
export function unlockSfx() {
  const c = audio();
  if (!c) return;
  void c.resume();
  // Play one silent sample: iOS only fully unlocks audio after a sound starts in a gesture.
  const b = c.createBuffer(1, 1, c.sampleRate);
  const src = c.createBufferSource();
  src.buffer = b;
  src.connect(c.destination);
  src.start();
}

// Wake the context again whenever the page comes back to the foreground.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && ctx && ctx.state !== 'running') void ctx.resume();
});

let noiseBuf: AudioBuffer | null = null;
function noise(c: AudioContext) {
  if (!noiseBuf) {
    noiseBuf = c.createBuffer(1, c.sampleRate, c.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  }
  const src = c.createBufferSource();
  src.buffer = noiseBuf;
  return src;
}

function env(c: AudioContext, peak: number, attack: number, decay: number, at = c.currentTime) {
  const g = c.createGain();
  g.gain.setValueAtTime(0.0001, at);
  g.gain.exponentialRampToValueAtTime(peak, at + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, at + attack + decay);
  return g;
}

/** A short, bright plastic tick. */
function tick(c: AudioContext, at: number, freq: number, peak: number, decay = 0.035) {
  const n = noise(c);
  const bp = c.createBiquadFilter();
  bp.type = 'bandpass';
  bp.frequency.value = freq;
  bp.Q.value = 4;
  const g = env(c, peak, 0.001, decay, at);
  n.connect(bp).connect(g).connect(master!);
  n.start(at, Math.random() * 0.5, decay + 0.05);
}

/** A low body thump under a click. */
function thump(c: AudioContext, at: number, freq: number, peak: number, decay = 0.08) {
  const o = c.createOscillator();
  o.type = 'sine';
  o.frequency.setValueAtTime(freq * 1.6, at);
  o.frequency.exponentialRampToValueAtTime(freq, at + 0.03);
  const g = env(c, peak, 0.002, decay, at);
  o.connect(g).connect(master!);
  o.start(at);
  o.stop(at + decay + 0.05);
}

/** Key press on the player. */
export function sfxKey() {
  play((c) => {
    const t = c.currentTime;
    tick(c, t, 3800, 0.25, 0.02);
    thump(c, t, 180, 0.12, 0.04);
  });
}

/** Lid latch releasing and the lid springing up. */
export function sfxLidOpen() {
  play((c) => {
    const t = c.currentTime;
    tick(c, t, 2600, 0.5, 0.03);
    thump(c, t, 120, 0.25, 0.07);
    tick(c, t + 0.07, 1800, 0.18, 0.05);
  });
}

/** Lid snapping shut. */
export function sfxLidClose() {
  play((c) => {
    const t = c.currentTime;
    tick(c, t, 3000, 0.6, 0.03);
    thump(c, t, 95, 0.4, 0.1);
    tick(c, t + 0.018, 5200, 0.2, 0.02);
  });
}

/** CD sliding over the plastic (out, or in), ending with a seat click when it goes in. */
export function sfxCdSlide(direction: 'out' | 'in') {
  play((c) => {
    const t = c.currentTime;
    const dur = 0.32;
    const n = noise(c);
    const bp = c.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.2;
    const [f0, f1] = direction === 'out' ? [2200, 700] : [700, 2000];
    bp.frequency.setValueAtTime(f0, t);
    bp.frequency.exponentialRampToValueAtTime(f1, t + dur);
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.16, t + 0.06);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    n.connect(bp).connect(g).connect(master!);
    n.start(t, Math.random() * 0.4, dur + 0.05);
    if (direction === 'in') {
      tick(c, t + dur - 0.02, 2400, 0.4, 0.025); // snaps onto the spindle
      thump(c, t + dur - 0.02, 160, 0.2, 0.05);
    }
  });
}

/** Disc motor spinning up and the laser seeking (a soft whir and a few ticks). */
export function sfxSpinUp() {
  play((c) => {
    const t = c.currentTime;
    const dur = 0.9;
    const o = c.createOscillator();
    o.type = 'sawtooth';
    o.frequency.setValueAtTime(60, t);
    o.frequency.exponentialRampToValueAtTime(320, t + dur * 0.8);
    const lp = c.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 900;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.05, t + 0.15);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(lp).connect(g).connect(master!);
    o.start(t);
    o.stop(t + dur + 0.05);
    for (const dt of [0.25, 0.42, 0.55]) tick(c, t + dt, 4500, 0.06, 0.015);
  });
}
