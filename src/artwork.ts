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

const KEY = (albumUri: string) => `disc.art3:${albumUri}`;

/** Step-by-step log for ?debug (set by the app). */
export let artLog: (msg: string) => void = () => undefined;
export function setArtLog(fn: (msg: string) => void) {
  artLog = fn;
}

// Clear results saved by the first version (it could save "nothing found" after a network error).
try {
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const k = localStorage.key(i);
    if (k?.startsWith('disc.art:') || k?.startsWith('disc.art2:')) localStorage.removeItem(k);
  }
} catch {
  /* ignore */
}
const HIT_TTL = 30 * 24 * 3600_000; // re-check found scans monthly
const MISS_TTL = 7 * 24 * 3600_000; // re-check "nothing found" weekly
const MB = 'https://musicbrainz.org/ws/2';
const AUDIODB = 'https://www.theaudiodb.com/api/v1/json/123'; // free shared key, 30 requests/minute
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
    // MusicBrainz answers 503 when an address asks too often (phone networks often
    // share one address between many people): wait and retry, longer each time.
    for (let attempt = 0; ; attempt++) {
      mbLast = Date.now();
      const res = await fetch(`${MB}${path}${path.includes('?') ? '&' : '?'}fmt=json`, { headers: { Accept: 'application/json' } });
      if (res.status === 404) return null;
      if (res.ok) return (await res.json()) as T;
      if ((res.status === 503 || res.status === 429) && attempt < 4) {
        const hinted = Number(res.headers.get('Retry-After'));
        const wait = Number.isFinite(hinted) && hinted > 0 ? hinted * 1000 : 1500 * 2 ** attempt;
        artLog(`MusicBrainz busy (HTTP ${res.status}), retrying in ${Math.round(wait / 1000)} s`);
        await new Promise((r) => setTimeout(r, wait + Math.random() * 500));
        continue;
      }
      throw new Error(`MusicBrainz HTTP ${res.status}`);
    }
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

/** A release's Cover Art Archive images; [] = it has none, null = the request failed. */
async function caaImages(mbid: string): Promise<CaaImage[] | null> {
  try {
    const res = await fetch(`${CAA}/release/${mbid}/`, { headers: { Accept: 'application/json' } });
    if (res.status === 404) return [];
    if (!res.ok) {
      artLog(`CAA ${mbid.slice(0, 8)}: HTTP ${res.status}`);
      return null;
    }
    const j = (await res.json()) as { images?: CaaImage[] };
    return j.images ?? [];
  } catch (err) {
    artLog(`CAA ${mbid.slice(0, 8)}: ${String(err)}`);
    return null;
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
        artLog(`lookup failed: ${String(err)}`);
        return null; // network trouble: don't cache, try again next time
      })
      .finally(() => inflight.delete(album.uri));
    inflight.set(album.uri, p);
  }
  return p;
}

// ---------- TheAudioDB: one search by artist + album name ----------
interface AudioDbAlbum {
  strAlbum?: string;
  strArtist?: string;
  strAlbumCDart?: string | null; // transparent disc image (made for media centres)
  strAlbumThumbBack?: string | null; // back cover
}

/** "Album (Deluxe Edition) - Remastered 2011" → "Album" */
const cleanTitle = (t: string) =>
  t
    .replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ')
    .replace(/\s+-\s+.*$/, '')
    .trim();
const norm = (t: string) => t.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '');

async function audioDb(artist: string, title: string): Promise<{ art: PhysicalArt; ok: boolean }> {
  const tries = [...new Set([title, cleanTitle(title)])].filter(Boolean);
  let ok = true;
  for (const t of tries) {
    try {
      const res = await fetch(`${AUDIODB}/searchalbum.php?s=${encodeURIComponent(artist)}&a=${encodeURIComponent(t)}`);
      if (!res.ok) {
        artLog(`TheAudioDB: HTTP ${res.status}`);
        ok = false;
        continue;
      }
      const j = (await res.json()) as { album?: AudioDbAlbum[] | null };
      const list = j.album ?? [];
      // Prefer an exact title match when the search returns several.
      const hit = list.find((a) => norm(a.strAlbum ?? '') === norm(t)) ?? list[0];
      artLog(`TheAudioDB "${t}": ${list.length} match(es)${hit ? `, disc ${hit.strAlbumCDart ? 'yes' : 'no'}, back ${hit.strAlbumThumbBack ? 'yes' : 'no'}` : ''}`);
      if (hit) {
        return {
          art: { cd: hit.strAlbumCDart || undefined, back: hit.strAlbumThumbBack || undefined },
          ok: true,
        };
      }
    } catch (err) {
      artLog(`TheAudioDB: ${String(err)}`);
      ok = false;
    }
  }
  return { art: {}, ok };
}

/** TheAudioDB first; MusicBrainz + Cover Art Archive only to fill what's missing. */
async function lookup(album: { uri: string; name: string; artist: string; upc?: string }): Promise<PhysicalArt | null> {
  const adb = await audioDb(album.artist, album.name);
  if (adb.art.cd && adb.art.back) {
    store(album.uri, adb.art);
    return adb.art;
  }
  let mbArt: PhysicalArt | null = null;
  let mbOk = true;
  try {
    mbArt = await lookupMusicBrainz(album);
  } catch (err) {
    artLog(`MusicBrainz: ${String(err)}`);
    mbOk = false;
  }
  const art: PhysicalArt = { cd: adb.art.cd ?? mbArt?.cd, back: adb.art.back ?? mbArt?.back };
  // Remember the answer, unless nothing was found because a request failed.
  if (art.cd || art.back || (adb.ok && mbOk)) store(album.uri, art);
  return art.cd || art.back ? art : null;
}

async function lookupMusicBrainz(album: { uri: string; name: string; artist: string; upc?: string }): Promise<PhysicalArt | null> {
  artLog(`MusicBrainz: "${album.name}" by ${album.artist} (UPC ${album.upc ?? 'none'})`);
  // 1. The release with Spotify's barcode, else a search by artist + title.
  let seed: MbRelease | undefined;
  if (album.upc) {
    const r = await mb<{ releases: MbRelease[] }>(`/release/?query=barcode:${encodeURIComponent(album.upc)}&limit=5`);
    seed = r?.releases?.[0];
    artLog(`barcode search: ${r?.releases?.length ?? 0} release(s)`);
  }
  if (!seed) {
    const q = `release:"${esc(cleanTitle(album.name) || album.name)}" AND artist:"${esc(album.artist)}"`;
    const r = await mb<{ releases: (MbRelease & { score?: number })[] }>(`/release/?query=${encodeURIComponent(q)}&limit=15`);
    const good = (r?.releases ?? []).filter((x) => (x.score ?? 100) >= 85);
    seed = good.find(isCD) ?? good[0];
    artLog(`name search: ${r?.releases?.length ?? 0} result(s), ${good.length} close match(es)`);
  }
  const rg = seed?.['release-group']?.id;
  if (!seed || !rg) {
    artLog('no MusicBrainz release found');
    return null;
  }

  // 2. Every pressing of the same album: the barcode match first, then CDs, then the rest.
  const browse = await mb<{ releases: MbRelease[] }>(`/release?release-group=${rg}&inc=media&limit=100`);
  const releases = browse?.releases?.length ? browse.releases : [seed];
  const score = (r: MbRelease) => (r.id === seed!.id ? 4 : 0) + (album.upc && r.barcode === album.upc ? 2 : 0) + (isCD(r) ? 1 : 0);
  const candidates = [...releases].sort((a, b) => score(b) - score(a)).slice(0, 12);
  artLog(`${releases.length} pressing(s), ${releases.filter(isCD).length} on CD; checking ${candidates.length}`);

  // 3. Their Cover Art Archive listings (no rate limit there), in parallel.
  const listings = await Promise.all(candidates.map((r) => caaImages(r.id)));
  const failed = listings.filter((l) => l === null).length;
  const lists = listings.filter((l): l is CaaImage[] => l !== null);
  const art: PhysicalArt = {};
  const medium = (imgs: CaaImage[]) => imgs.find((i) => i.types.includes('Medium'));
  const backOf = (imgs: CaaImage[]) => imgs.find((i) => i.back || i.types.includes('Back'));
  // Prefer a release that has both, so the disc and the back match.
  for (const imgs of lists) {
    const cd = medium(imgs);
    const back = backOf(imgs);
    if (cd && back) {
      art.cd = big(cd);
      art.back = big(back);
      break;
    }
  }
  for (const imgs of lists) {
    if (!art.cd && medium(imgs)) art.cd = big(medium(imgs)!);
    if (!art.back && backOf(imgs)) art.back = big(backOf(imgs)!);
  }
  artLog(`scans: disc ${art.cd ? 'yes' : 'no'}, back ${art.back ? 'yes' : 'no'}${failed ? ` (${failed} request(s) failed)` : ''}`);
  if (!art.cd && !art.back && failed > 0) throw new Error(`${failed} Cover Art Archive request(s) failed`);
  return art.cd || art.back ? art : null;
}
