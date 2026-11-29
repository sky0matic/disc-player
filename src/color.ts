// Pulls a background colour and an accent colour out of an album cover.
// Downsamples to 48×48 on a canvas, buckets pixels by hue/lightness and
// favours saturated buckets so the result isn't a muddy average.

export interface Palette {
  bg: string; // dark enough for white text
  accent: string; // bright enough to read on bg
  /** 16×16 PNG of the cover: scaled up full-screen it is already a soft blur. */
  backdrop?: string;
}

export const FALLBACK: Palette = { bg: 'hsl(260 14% 14%)', accent: 'hsl(30 100% 72%)' };

type HSL = [number, number, number];

function rgbToHsl(r: number, g: number, b: number): HSL {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const css = ([h, s, l]: HSL) => `hsl(${h.toFixed(0)} ${(s * 100).toFixed(0)}% ${(l * 100).toFixed(0)}%)`;

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous'; // needed to read pixels back from the canvas
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('cover failed to load'));
    img.src = url;
  });
}

interface Bucket {
  weight: number;
  r: number;
  g: number;
  b: number;
  n: number;
  sat: number;
}

const cache = new Map<string, Palette>();

export async function extractPalette(url: string): Promise<Palette> {
  const hit = cache.get(url);
  if (hit) return hit;

  try {
    const img = await loadImage(url);
    const size = 48;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return FALLBACK;
    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size); // throws if CORS taints the canvas

    const buckets = new Map<number, Bucket>();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 125) continue;
      const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
      const [h, s, l] = rgbToHsl(r, g, b);
      // 18 hue slices × 4 lightness bands; greys get their own slice.
      const hueKey = s < 0.12 ? 18 : Math.floor(h / 20);
      const key = hueKey * 4 + Math.min(3, Math.floor(l * 4));
      // Saturated mid-tones count most; near-black/near-white count little.
      const extreme = l < 0.08 || l > 0.92 ? 0.15 : 1;
      const w = (0.25 + s) * extreme;
      const bk = buckets.get(key) ?? { weight: 0, r: 0, g: 0, b: 0, n: 0, sat: 0 };
      bk.weight += w;
      bk.r += r;
      bk.g += g;
      bk.b += b;
      bk.n += 1;
      bk.sat += s;
      buckets.set(key, bk);
    }

    const ranked = [...buckets.values()]
      .filter((b) => b.n > 0)
      .map((b) => ({ ...b, hsl: rgbToHsl(b.r / b.n, b.g / b.n, b.b / b.n) }))
      .sort((a, b) => b.weight - a.weight);
    if (ranked.length === 0) return FALLBACK;

    // Background: the dominant colour, darkened so white text stays readable.
    const [bh, bs, bl] = ranked[0].hsl;
    const bg: HSL = [bh, clamp(bs, 0, 0.7), clamp(bl, 0.16, 0.36)];

    // Accent: the most saturated well-represented colour, lifted to read on bg.
    const total = ranked.reduce((t, b) => t + b.n, 0);
    const vivid = ranked
      .filter((b) => b.n / total > 0.02 && b.hsl[1] > 0.3)
      .sort((a, b) => b.hsl[1] * Math.sqrt(b.n) - a.hsl[1] * Math.sqrt(a.n))[0];
    const [ah, as] = vivid ? vivid.hsl : [bh, bs];
    const accent: HSL = as < 0.2 ? [0, 0, 0.92] : [ah, clamp(as, 0.55, 0.95), 0.74];

    // Downscaling does most of the blurring for free, so the CSS blur on the
    // full-screen layer can stay small (cheap to paint on every song change).
    let backdrop: string | undefined;
    try {
      const tiny = document.createElement('canvas');
      tiny.width = tiny.height = 16;
      tiny.getContext('2d')?.drawImage(canvas, 0, 0, 16, 16);
      backdrop = tiny.toDataURL('image/png');
    } catch {
      backdrop = undefined;
    }

    const palette = { bg: css(bg), accent: css(accent), backdrop };
    cache.set(url, palette);
    return palette;
  } catch (err) {
    console.warn('[color] could not read cover, using fallback', err);
    return FALLBACK;
  }
}
