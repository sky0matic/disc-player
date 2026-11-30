// Remote mode: Disc Player shows and controls playback on another Spotify device
// (typically the Spotify app on the same phone) through the Web API, instead of
// playing in the browser. The phone's own Spotify app then handles background play,
// the lock screen and the media notification.
import { api } from './api';

export interface Device {
  id: string;
  name: string;
  type: string;
  is_active: boolean;
  volume_percent?: number | null;
  supports_volume?: boolean;
}

interface PlayerResponse {
  device: Device;
  shuffle_state: boolean;
  repeat_state: 'off' | 'context' | 'track';
  timestamp: number;
  context: { uri: string; type: string } | null;
  progress_ms: number | null;
  is_playing: boolean;
  currently_playing_type: string;
  actions?: { disallows?: Record<string, boolean> };
  item: {
    uri: string;
    id: string;
    name: string;
    duration_ms: number;
    type: string;
    artists: { name: string; uri: string }[];
    album: { uri: string; name: string; images: { url: string; width: number | null; height: number | null }[] };
    linked_from?: { uri: string; id: string };
  } | null;
}

const reasons = (disallowed?: boolean) => (disallowed ? ['context_disallow'] : undefined);

/** What is playing on the user's active device, shaped like a Web Playback SDK state. */
export async function fetchRemoteState(): Promise<{ state: Spotify.PlaybackState | null; device: Device | null }> {
  const r = await api<PlayerResponse>('/me/player');
  if (!r || !r.item || r.currently_playing_type !== 'track') return { state: null, device: r?.device ?? null };
  const it = r.item;
  const d = r.actions?.disallows ?? {};
  const state = {
    context: { uri: r.context?.uri ?? null, metadata: { context_type: r.context?.type ?? '' } },
    disallows: {},
    duration: it.duration_ms,
    paused: !r.is_playing,
    position: r.progress_ms ?? 0,
    repeat_mode: r.repeat_state === 'track' ? 2 : r.repeat_state === 'context' ? 1 : 0,
    shuffle: r.shuffle_state,
    timestamp: r.timestamp,
    restrictions: {
      disallow_toggling_shuffle_reasons: reasons(d.toggling_shuffle),
      disallow_toggling_repeat_context_reasons: reasons(d.toggling_repeat_context),
      disallow_toggling_repeat_track_reasons: reasons(d.toggling_repeat_track),
    },
    track_window: {
      current_track: {
        uri: it.uri,
        id: it.id,
        type: 'track',
        media_type: 'audio',
        name: it.name,
        is_playable: true,
        duration_ms: it.duration_ms,
        artists: it.artists.map((a) => ({ name: a.name, uri: a.uri, url: '' })),
        album: { uri: it.album.uri, name: it.album.name, images: it.album.images.map((i) => ({ url: i.url, width: i.width ?? undefined, height: i.height ?? undefined })) },
        linked_from: { uri: it.linked_from?.uri ?? null, id: it.linked_from?.id ?? null },
        uid: '',
        track_type: 'audio',
      },
      previous_tracks: [],
      next_tracks: [],
    },
  } as unknown as Spotify.PlaybackState;
  return { state, device: r.device };
}

export async function listDevices(): Promise<Device[]> {
  const r = await api<{ devices: Device[] }>('/me/player/devices');
  return r?.devices ?? [];
}

const q = (o: Record<string, string | undefined>) =>
  new URLSearchParams(Object.entries(o).filter((e): e is [string, string] => !!e[1])).toString();

export const remote = {
  pause: () => api('/me/player/pause', { method: 'PUT' }),
  resume: (deviceId?: string) => api(`/me/player/play?${q({ device_id: deviceId })}`, { method: 'PUT' }),
  next: () => api('/me/player/next', { method: 'POST' }),
  previous: () => api('/me/player/previous', { method: 'POST' }),
  seek: (ms: number) => api(`/me/player/seek?${q({ position_ms: String(Math.max(0, Math.round(ms))) })}`, { method: 'PUT' }),
  /** Move playback to another device (and optionally start it there). */
  transfer: (deviceId: string, play: boolean) =>
    api('/me/player', { method: 'PUT', body: JSON.stringify({ device_ids: [deviceId], play }) }),
  /** Start a playlist/album on a device. */
  playContext: (contextUri: string, deviceId?: string, startAtUri?: string) =>
    api(`/me/player/play?${q({ device_id: deviceId })}`, {
      method: 'PUT',
      body: JSON.stringify({ context_uri: contextUri, ...(startAtUri ? { offset: { uri: startAtUri } } : {}) }),
    }),
  setVolume: (percent: number, deviceId?: string) =>
    api(`/me/player/volume?${q({ volume_percent: String(Math.round(percent)), device_id: deviceId })}`, { method: 'PUT' }),
};

export interface Playlist {
  id: string;
  name: string;
  uri: string;
  images: { url: string; width: number | null; height: number | null }[] | null;
  owner?: { display_name?: string };
  tracks?: { total: number };
  items?: { total: number };
}

/** The user's playlists (own and followed), up to 200. */
export async function fetchPlaylists(): Promise<Playlist[]> {
  const out: Playlist[] = [];
  for (let offset = 0; offset < 200; offset += 50) {
    const page = await api<{ items: Playlist[]; next: string | null }>(`/me/playlists?limit=50&offset=${offset}`);
    if (!page) break;
    out.push(...page.items.filter(Boolean));
    if (!page.next) break;
  }
  return out;
}

/** The next song in the queue: its album (for preloading the cover and scans). */
export async function fetchNextAlbum(): Promise<{ uri: string; name: string; artist: string; images: { url: string; width?: number }[] } | null> {
  const r = await api<{ queue: { artists?: { name: string }[]; album?: { uri: string; name: string; images: { url: string; width: number | null }[] } }[] }>('/me/player/queue');
  const n = r?.queue?.[0];
  if (!n?.album) return null;
  return {
    uri: n.album.uri,
    name: n.album.name,
    artist: n.artists?.[0]?.name ?? '',
    images: n.album.images.map((i) => ({ url: i.url, width: i.width ?? undefined })),
  };
}

/** Cover images of the next song in the queue (for preloading). */
export async function fetchNextImages(): Promise<{ url: string; width?: number; height?: number }[] | undefined> {
  const r = await api<{ queue: { album?: { images: { url: string; width: number | null; height: number | null }[] } }[] }>('/me/player/queue');
  return r?.queue?.[0]?.album?.images.map((i) => ({ url: i.url, width: i.width ?? undefined, height: i.height ?? undefined }));
}

// ---------- Album (back of the CD case) ----------
export interface AlbumTrack {
  uri: string;
  name: string;
  track_number: number;
  disc_number: number;
  duration_ms: number;
  linked_from?: { uri: string };
}
export interface Album {
  uri: string;
  name: string;
  artists: { name: string }[];
  release_date?: string;
  total_tracks?: number;
  upc?: string;
  tracks: AlbumTrack[];
}

const albumCache = new Map<string, Album>();

/** An album with all its tracks (paged 50 at a time). */
export async function fetchAlbum(albumUri: string): Promise<Album> {
  const hit = albumCache.get(albumUri);
  if (hit) return hit;
  const id = albumUri.split(':').pop() ?? '';
  type Page = { items: AlbumTrack[]; next: string | null };
  const r = await api<Omit<Album, 'tracks' | 'upc'> & { tracks?: Page; items?: Page; external_ids?: { upc?: string } }>(`/albums/${id}`);
  if (!r) throw new Error('album not found');
  const first = r.tracks ?? r.items ?? { items: [], next: null };
  const tracks = [...first.items];
  for (let offset = tracks.length; first.next && offset < 500; offset += 50) {
    const page = await api<Page>(`/albums/${id}/tracks?limit=50&offset=${offset}`);
    if (!page?.items.length) break;
    tracks.push(...page.items);
    if (!page.next) break;
  }
  const album: Album = {
    uri: r.uri,
    name: r.name,
    artists: r.artists,
    release_date: r.release_date,
    total_tracks: r.total_tracks,
    upc: r.external_ids?.upc,
    tracks,
  };
  albumCache.set(albumUri, album);
  return album;
}

// ---------- Queue ----------
export interface QueueItem {
  uri: string;
  name: string;
  type: string;
  artists?: { name: string }[];
  show?: { name: string };
  album?: { images: { url: string; width: number | null }[] };
  images?: { url: string; width: number | null }[];
}

export async function fetchQueue(): Promise<{ now: QueueItem | null; next: QueueItem[] }> {
  const r = await api<{ currently_playing: QueueItem | null; queue: QueueItem[] }>('/me/player/queue');
  return { now: r?.currently_playing ?? null, next: r?.queue ?? [] };
}

/** A playlist's display name (used to recognise the Liked Songs playlist). */
export async function fetchPlaylistName(playlistUri: string): Promise<string> {
  const id = playlistUri.split(':').pop() ?? '';
  const r = await api<{ name?: string }>(`/playlists/${id}?fields=name`);
  return r?.name ?? '';
}

/** The user's Spotify id (for their Liked Songs context URI). */
let meId = '';
export async function fetchMyId(): Promise<string> {
  if (meId) return meId;
  const r = await api<{ id: string }>('/me');
  meId = r?.id ?? '';
  return meId;
}

export interface RecentContext {
  uri: string;
  lastSong: string;
  lastArtist: string;
  cover?: string;
  playedAt: string;
}

/** Playlists the user played recently (newest first), with the last song heard from each. */
export async function fetchRecentPlaylistContexts(): Promise<RecentContext[]> {
  type Item = {
    played_at: string;
    context: { type: string; uri: string } | null;
    track: { name: string; artists: { name: string }[]; album: { images: { url: string; width: number | null }[] } };
  };
  const r = await api<{ items: Item[] }>('/me/player/recently-played?limit=50');
  const seen = new Map<string, RecentContext>();
  for (const it of r?.items ?? []) {
    const uri = it.context?.uri;
    if (!uri || !uri.startsWith('spotify:playlist:') || seen.has(uri)) continue;
    const img = [...(it.track.album.images ?? [])].sort((a, b) => (a.width ?? 999) - (b.width ?? 999)).find((i) => (i.width ?? 300) >= 200);
    seen.set(uri, {
      uri,
      lastSong: it.track.name,
      lastArtist: it.track.artists[0]?.name ?? '',
      cover: img?.url ?? it.track.album.images[0]?.url,
      playedAt: it.played_at,
    });
  }
  return [...seen.values()];
}
