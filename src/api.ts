import { getAccessToken } from './auth';

/** Spotify's own explanation from an error body, e.g. "Player command failed: Restriction violated". */
export function apiErrorText(err: unknown): string {
  if (!(err instanceof ApiError)) return '';
  try {
    const body = JSON.parse(err.message) as { error?: { message?: string; reason?: string } };
    const m = body.error?.message ?? '';
    return `${err.status}${m ? `: ${m}` : ''}`;
  } catch {
    return String(err.status);
  }
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Thin Web API wrapper: auth header, one retry on 401 (refresh) and 429 (back off). */
export async function api<T = unknown>(path: string, init: RequestInit = {}, retry = true): Promise<T | null> {
  const token = await getAccessToken();
  const res = await fetch(`https://api.spotify.com/v1${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...init.headers,
    },
  });

  if (res.status === 401 && retry) {
    await getAccessToken(true);
    return api<T>(path, init, false);
  }
  if (res.status === 429 && retry) {
    const wait = Number(res.headers.get('Retry-After') ?? '1');
    await sleep(Math.min(wait, 10) * 1000);
    return api<T>(path, init, false);
  }
  if (!res.ok) throw new ApiError(res.status, await res.text());

  const text = await res.text();
  return text ? (JSON.parse(text) as T) : null;
}

const q = (o: Record<string, string>) => new URLSearchParams(o).toString();

export const spotify = {
  transferPlayback: (deviceId: string, play = false) =>
    api('/me/player', { method: 'PUT', body: JSON.stringify({ device_ids: [deviceId], play }) }),

  play: (deviceId: string) => api(`/me/player/play?${q({ device_id: deviceId })}`, { method: 'PUT' }),

  // device_id is optional: without it Spotify targets whichever device is active.
  setShuffle: (on: boolean, deviceId?: string) =>
    api(`/me/player/shuffle?${q({ state: String(on), ...(deviceId ? { device_id: deviceId } : {}) })}`, { method: 'PUT' }),

  setRepeat: (mode: 'off' | 'context' | 'track', deviceId?: string) =>
    api(`/me/player/repeat?${q({ state: mode, ...(deviceId ? { device_id: deviceId } : {}) })}`, { method: 'PUT' }),

  // Library endpoints from the February 2026 Web API changes: Spotify URIs passed as a
  // comma-separated `uris` query parameter (not a JSON body).
  savedStatus: async (uris: string[]) => {
    const r = await api<boolean[]>(`/me/library/contains?${q({ uris: uris.join(',') })}`);
    return Array.isArray(r) ? r : uris.map(() => false);
  },
  save: (uri: string) => api(`/me/library?${q({ uris: uri })}`, { method: 'PUT' }),
  unsave: (uris: string[]) => api(`/me/library?${q({ uris: uris.join(',') })}`, { method: 'DELETE' }),
};
