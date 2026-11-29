import { getAccessToken } from './auth';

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

  setShuffle: (on: boolean, deviceId: string) =>
    api(`/me/player/shuffle?${q({ state: String(on), device_id: deviceId })}`, { method: 'PUT' }),

  setRepeat: (mode: 'off' | 'context' | 'track', deviceId: string) =>
    api(`/me/player/repeat?${q({ state: mode, device_id: deviceId })}`, { method: 'PUT' }),

  // Library endpoints as of the February 2026 Web API changes (URIs, not IDs).
  isSaved: async (uri: string) => {
    const r = await api<boolean[]>(`/me/library/contains?${q({ uris: uri })}`);
    return Array.isArray(r) ? r[0] === true : false;
  },
  save: (uri: string) => api('/me/library', { method: 'PUT', body: JSON.stringify({ uris: [uri] }) }),
  unsave: (uri: string) => api('/me/library', { method: 'DELETE', body: JSON.stringify({ uris: [uri] }) }),
};
