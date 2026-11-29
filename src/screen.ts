// Keep the screen on (Screen Wake Lock API) and full screen (Fullscreen API).

const WAKE_KEY = 'disc.keepScreenOn';
let sentinel: WakeLockSentinel | null = null;
let wanted = false;

export const wakeLockSupported = () => 'wakeLock' in navigator;

export function savedKeepOn(): boolean {
  try {
    return localStorage.getItem(WAKE_KEY) === '1';
  } catch {
    return false;
  }
}

async function acquire() {
  if (!wanted || sentinel || document.visibilityState !== 'visible' || !wakeLockSupported()) return;
  try {
    sentinel = await navigator.wakeLock.request('screen');
    sentinel.addEventListener('release', () => {
      sentinel = null;
    });
  } catch (err) {
    console.warn('[wake lock]', err); // e.g. battery saver on
  }
}

/** Turn "keep screen on" on or off (remembered). The browser drops the lock when the
 *  app is hidden, so it is taken again whenever the app comes back. */
export async function setKeepOn(on: boolean) {
  wanted = on;
  try {
    localStorage.setItem(WAKE_KEY, on ? '1' : '0');
  } catch {
    /* ignore */
  }
  if (on) await acquire();
  else if (sentinel) {
    await sentinel.release().catch(() => undefined);
    sentinel = null;
  }
}

document.addEventListener('visibilitychange', () => void acquire());

// ---------- Full screen ----------
export const fullscreenSupported = () => !!document.fullscreenEnabled;
export const isFullscreen = () => !!document.fullscreenElement;

export async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
  } catch (err) {
    console.warn('[fullscreen]', err);
  }
}
