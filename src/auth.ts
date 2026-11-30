// Authorization Code + PKCE flow — no client secret, safe for a browser-only app.

const CLIENT_ID = (import.meta.env.VITE_SPOTIFY_CLIENT_ID as string | undefined)?.trim() ?? '';
// Local dev comes back to /callback; the hosted build (GitHub Pages can't serve
// extra routes) comes back to the app's own address, e.g. https://you.github.io/disc-player/
const BASE = import.meta.env.BASE_URL;
export const REDIRECT_URI = import.meta.env.DEV ? `${location.origin}/callback` : `${location.origin}${BASE}`;

const SCOPES = [
  'streaming', // Web Playback SDK
  'user-read-email',
  'user-read-private',
  'user-read-playback-state',
  'user-modify-playback-state',
  'user-library-read', // "is this song liked?"
  'user-library-modify', // like / unlike
  'playlist-read-private', // playlist picker: your playlists
  'playlist-read-collaborative', // …and collaborative ones
  'user-read-recently-played', // playlist sheet: recently played Spotify mixes
];

const TOKEN_KEY = 'disc.tokens';
const RETURN_KEY = 'disc.returnTo'; // the page's query (e.g. ?overlay) to restore after login
const VERIFIER_KEY = 'disc.verifier';

interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_at: number; // epoch ms
}

export const hasClientId = () => CLIENT_ID.length > 0;

function b64url(bytes: ArrayBuffer | Uint8Array): string {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of arr) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function loadTokens(): Tokens | null {
  try {
    const raw = localStorage.getItem(TOKEN_KEY);
    return raw ? (JSON.parse(raw) as Tokens) : null;
  } catch {
    return null;
  }
}

function saveTokens(t: { access_token: string; refresh_token?: string; expires_in: number }, prev?: Tokens | null) {
  const tokens: Tokens = {
    access_token: t.access_token,
    refresh_token: t.refresh_token ?? prev?.refresh_token ?? '',
    expires_at: Date.now() + t.expires_in * 1000,
  };
  localStorage.setItem(TOKEN_KEY, JSON.stringify(tokens));
  return tokens;
}

export const isLoggedIn = () => loadTokens() !== null;

export async function login(): Promise<void> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  localStorage.setItem(VERIFIER_KEY, verifier);
  localStorage.setItem(RETURN_KEY, location.search);

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    scope: SCOPES.join(' '),
    code_challenge_method: 'S256',
    code_challenge: challenge,
    redirect_uri: REDIRECT_URI,
  });
  location.assign(`https://accounts.spotify.com/authorize?${params}`);
}

export function logout(): void {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(VERIFIER_KEY);
}

async function tokenRequest(body: Record<string, string>) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...body }),
  });
  if (!res.ok) throw new Error(`Token request failed (${res.status}): ${await res.text()}`);
  return res.json() as Promise<{ access_token: string; refresh_token?: string; expires_in: number }>;
}

/** Call once on page load. Returns an error message if the redirect carried one. */
export async function handleRedirect(): Promise<string | null> {
  const params = new URLSearchParams(location.search);
  if (!params.has('code') && !params.has('error')) return null;
  const back = localStorage.getItem(RETURN_KEY) ?? '';
  localStorage.removeItem(RETURN_KEY);
  history.replaceState(null, '', BASE + (back.startsWith('?') ? back : ''));

  const error = params.get('error');
  if (error) return error === 'access_denied' ? 'Spotify access was declined.' : `Spotify said: ${error}`;

  const code = params.get('code');
  const verifier = localStorage.getItem(VERIFIER_KEY);
  if (!code || !verifier) return null;

  const t = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  });
  localStorage.removeItem(VERIFIER_KEY);
  saveTokens(t);
  return null;
}

let refreshing: Promise<Tokens> | null = null;

async function refresh(current: Tokens): Promise<Tokens> {
  refreshing ??= tokenRequest({ grant_type: 'refresh_token', refresh_token: current.refresh_token })
    .then((t) => saveTokens(t, current))
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

/** A valid access token, refreshed if it expires within a minute. */
export async function getAccessToken(force = false): Promise<string> {
  const t = loadTokens();
  if (!t) throw new Error('Not logged in');
  if (force || Date.now() > t.expires_at - 60_000) return (await refresh(t)).access_token;
  return t.access_token;
}
