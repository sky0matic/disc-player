// Real CD and back-cover scans from the Cover Art Archive (MusicBrainz).
//
// Spotify album → its barcode (UPC) → the MusicBrainz release with that barcode
// (or, failing that, a search by artist + title) → every CD pressing of the same
// album (release group) → their Cover Art Archive listings, keeping the first scan
// tagged "Medium" (the disc itself) and the first tagged "Back".
//
// Results, including "nothing found", are cached per album on this device.
// MusicBrainz allows about 1 request per second, so its calls are queued.

export interface PhysicalArt {
  cd?: string; // scan of the disc
  back?: string; // scan of the back cover
}

interface Cached extends PhysicalArt {
  at: number;
}

const KEY = (albumUri: string) => `disc.art:${albumUri}`;
const HIT_TTL = 30 * 24 * 3600_000; // re-check found scans monthly
const MISS_TTL = 7 * 24 * 3600_000; // re-check "nothing found" weekly
const MB = 'https://musicbrainz.org/ws/2';
const CAA = 'https://coverartarchive.org';

export function cachedPhysicalArt(albumUri: string): PhysicalArt | null | undefined {
  try {
    const raw = localStorage.getItem(KEY(albumUri));
    if (!raw) return undefined;
    const c = JSON.parse(raw) as Cached;
    const ttl = c.cd || c.back ? HIT_TTL : MISS_TTL;
    if (Date.now() - c.at > ttl) return undefined;
    return c.cd || c.back ? { cd: c.cd, back: c.back } : null;
  } catch {
    return undefined;
  }
}

function store(albumUri: string, art: PhysicalArt) {
  try {
    localStorage.setItem(KEY(albumUri), JSON.stringify({ ...art, at: Date.now() } satisfies Cached));
  } catch {
    /* storage full: just don't cache */
  }
}

// ---------- MusicBrainz: one request at a time, ~1.1 s apart ----------
let mbChain: Promise<unknown> = Promise.resolve();
let mbLast = 0;
function mb<T>(path: string): Promise<T | null> {
  const run = async () => {
    const wait = mbLast + 1100 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    mbLast = Date.now();
    const res = await fetch(`${MB}${path}${path.includes('?') ? '&' : '?'}fmt=json`, { headers: { Accept: 'application/json' } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`MusicBrainz ${res.status}`);
    return (await res.json()) as T;
  };
  const p = mbChain.then(run, run);
  mbChain = p.catch(() => undefined);
  return p;
}

interface MbRelease {
  id: string;
  title: string;
  barcode?: string | null;
  'release-group'?: { id: string };
  media?: { format?: string | null }[];
}

const isCD = (r: MbRelease) => (r.media ?? []).some((m) => /CD/i.test(m.format ?? ''));
const esc = (s: string) => s.replace(/([+\-&|!(){}[\]^"~*?:\\/])/g, '\\$1');

interface CaaImage {
  types: string[];
  front: boolean;
  back: boolean;
  image: string;
  thumbnails: Record<string, string>;
}

async function caaImages(mbid: string): Promise<CaaImage[]> {
  try {
    const res = await fetch(`${CAA}/release/${mbid}/`, { headers: { Accept: 'application/json' } });
    if (!res.ok) return [];
    const j = (await res.json()) as { images?: CaaImage[] };
    return j.images ?? [];
  } catch {
    return [];
  }
}

const big = (img: CaaImage) => (img.thumbnails['1200'] ?? img.thumbnails.large ?? img.image).replace(/^http:/, 'https:');

const inflight = new Map<string, Promise<PhysicalArt | null>>();

/** Find real CD / back scans for a Spotify album. Never throws; null = nothing found. */
export function findPhysicalArt(album: { uri: string; name: string; artist: string; upc?: string }): Promise<PhysicalArt | null> {
  const cached = cachedPhysicalArt(album.uri);
  if (cached !== undefined) return Promise.resolve(cached);
  let p = inflight.get(album.uri);
  if (!p) {
    p = lookup(album)
      .catch((err) => {
        console.warn('[artwork]', err);
        return null; // network trouble: don't cache, try again next time
      })
      .finally(() => inflight.delete(album.uri));
    inflight.set(album.uri, p);
  }
  return p;
}

async function lookup(album: { uri: string; name: string; artist: string; upc?: string }): Promise<PhysicalArt | null> {
  // 1. The release with Spotify's barcode, else a search by artist + title.
  let seed: MbRelease | undefined;
  if (album.upc) {
    const r = await mb<{ releases: MbRelease[] }>(`/release/?query=barcode:${encodeURIComponent(album.upc)}&limit=5`);
    seed = r?.releases?.[0];
  }
  if (!seed) {
    const q = `release:"${esc(album.name)}" AND artist:"${esc(album.artist)}"`;
    const r = await mb<{ releases: (MbRelease & { score?: number })[] }>(`/release/?query=${encodeURIComponent(q)}&limit=10`);
    seed = r?.releases?.find((x) => (x.score ?? 100) >= 90 && isCD(x)) ?? r?.releases?.find((x) => (x.score ?? 100) >= 90);
  }
  const rg = seed?.['release-group']?.id;
  if (!seed || !rg) {
    store(album.uri, {});
    return null;
  }

  // 2. Every pressing of the same album; CD pressings first, the barcode match first of all.
  const browse = await mb<{ releases: MbRelease[] }>(`/release?release-group=${rg}&inc=media&limit=50`);
  const releases = browse?.releases ?? [seed];
  const ranked = [...releases].sort((a, b) => {
    const score = (r: MbRelease) => (r.id === seed!.id ? 4 : 0) + (album.upc && r.barcode === album.upc ? 2 : 0) + (isCD(r) ? 1 : 0);
    return score(b) - score(a);
  });
  const candidates = ranked.filter(isCD).slice(0, 8);
  if (!candidates.length) {
    store(album.uri, {});
    return null;
  }

  // 3. Their Cover Art Archive listings (no rate limit there), in parallel.
  const listings = await Promise.all(candidates.map((r) => caaImages(r.id)));
  const art: PhysicalArt = {};
  // Prefer a release that has both, so the disc and the back match.
  for (const imgs of listings) {
    const cd = imgs.find((i) => i.types.includes('Medium'));
    const back = imgs.find((i) => i.back || i.types.includes('Back'));
    if (cd && back) {
      art.cd = big(cd);
      art.back = big(back);
      break;
    }
  }
  for (const imgs of listings) {
    if (!art.cd) {
      const cd = imgs.find((i) => i.types.includes('Medium'));
      if (cd) art.cd = big(cd);
    }
    if (!art.back) {
      const back = imgs.find((i) => i.back || i.types.includes('Back'));
      if (back) art.back = big(back);
    }
  }
  store(album.uri, art);
  return art.cd || art.back ? art : null;
}
