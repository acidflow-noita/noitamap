import { getCachedMapVersions, getTileData, NG_PLUS_MAP, type DynamicMapName } from '../data_sources/tile_data';

export type SkyMode = 'regular' | 'nightmare' | 'ng-plus';
export const skyMapNames: Record<SkyMode, DynamicMapName> = {
  regular: 'dynamic-main-branch', nightmare: 'nightmare-dynamic-main-branch', 'ng-plus': NG_PLUS_MAP,
};
const archives: Record<SkyMode, URL> = {
  regular: new URL('./sky-mask-regular.bin', import.meta.url),
  nightmare: new URL('./sky-mask-nightmare.bin', import.meta.url),
  'ng-plus': new URL('./sky-mask-ng-plus.bin', import.meta.url),
};
const group = 32; // 32 guide samples / 512 world pixels
const setBit = (bits: Uint8Array, i: number) => { bits[i >>> 3] |= 1 << (i & 7); };
const bitAt = (bits: Uint8Array, i: number) => (bits[i >>> 3] >>> (i & 7)) & 1;

/** Connected exterior air in the *populated* game capture. In particular an
 * emptied coalmine with exactly the same black RGB is outside this guide. */
export class SkyGuide {
  readonly left: number;
  readonly top: number;
  readonly step: number;
  readonly width: number;
  readonly height: number;
  private bits: Uint8Array;
  private erased: Uint8Array;
  private groups: Uint8Array;
  private stride: number;
  constructor(data: ArrayBuffer) {
    const view = new DataView(data);
    if (view.getUint32(0) !== 0x534b5932) throw new Error('Invalid sky mask');
    this.left = view.getInt32(4, true); this.top = view.getInt32(8, true);
    this.step = view.getInt32(12, true);
    this.width = view.getInt32(16, true); this.height = view.getInt32(20, true);
    const fieldSize = this.width * this.height / 8;
    if (this.step !== 16 || this.width <= 0 || this.width % 8 || this.height <= 0 ||
        data.byteLength !== 24 + 2 * fieldSize) throw new Error('Invalid sky mask dimensions');
    this.bits = new Uint8Array(data, 24, fieldSize);
    this.erased = new Uint8Array(data, 24 + fieldSize, fieldSize);
    this.stride = Math.ceil(this.width / group);
    this.groups = new Uint8Array(this.stride * Math.ceil(this.height / group));
    for (let y = 0; y < this.height; y++) {
      const row = y * (this.width / 8), dest = (y >>> 5) * this.stride;
      for (let x = 0; x < this.width / 8; x++) if (this.bits[row + x]) this.groups[dest + (x >>> 2)] = 1;
    }
  }

  private has(x: number, y: number): number {
    return x >= 0 && x < this.width && y >= 0 && y < this.height ? bitAt(this.bits, y * this.width + x) : 0;
  }
  intersects(x: number, y: number, width: number, height: number): boolean {
    if (width <= 0 || height <= 0) return false;
    const period = group * this.step;
    const firstX = Math.max(0, Math.floor((x - this.left - this.step) / period));
    const lastX = Math.min(this.stride, Math.ceil((x + width - this.left + this.step) / period));
    const firstY = Math.max(0, Math.floor((y - this.top - this.step) / period));
    const lastY = Math.min(Math.ceil(this.height / group), Math.ceil((y + height - this.top + this.step) / period));
    for (let row = firstY; row < lastY; row++) for (let col = firstX; col < lastX; col++)
      if (this.groups[row * this.stride + col]) return true;
    return false;
  }

  // 2 = exterior witness, 1 = the boundary where the native silhouette decides.
  classify(x: number, y: number, size: number): number {
    const u = Math.floor((x - this.left) / this.step), v = Math.floor((y - this.top) / this.step);
    if (u < 0 || u >= this.width || v < 0 || v >= this.height) return 0;
    if (size > this.step) {
      const endX = Math.ceil((x + size - this.left) / this.step), endY = Math.ceil((y + size - this.top) / this.step);
      if (endX > this.width || endY > this.height) return 0;
      for (let j = v; j < endY; j++) for (let i = u; i < endX; i++) if (!this.has(i, j)) return 0;
      return 2;
    }
    if (this.has(u, v)) return 2;
    // A coarse pixel containing a statue, its foliage or the player loses
    // the black air behind it when the DZI is downsampled. Let the native
    // silhouette decide connectivity throughout preserved scenery. Chunks
    // erased by the capture mod remain closed even when they touch the sky.
    if (bitAt(this.erased, v * this.width + u)) return 0;
    return this.groups[(v >>> 5) * this.stride + (u >>> 5)] ? 1 : 0;
  }
}

type CapturedMask = {
  bits: Uint8Array; width: number; height: number;
  // Pairs of tile index and captured RGB for mixed edge candidates at reduced zoom.
  border: Uint32Array;
};
/** Black alone is ambiguous even outdoors. Keep only black connected through
 * this actual capture tile to its exterior and confirmed by a guide witness.
 * Black enclosed in a floating landmark and every colored pixel stay opaque. */
export function capturedSkyMask(guide: Pick<SkyGuide, 'classify'>, x: number, y: number, step: number,
  width: number, height: number, rgba: Uint8ClampedArray): CapturedMask {
  if (rgba.length !== 4 * width * height) throw new Error('Invalid captured pixel buffer');
  const flags = new Uint8Array(width * height), bits = new Uint8Array(Math.ceil(flags.length / 8));
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const n = j * width + i, p = n * 4;
    if ((rgba[p] | rgba[p + 1] | rgba[p + 2]) === 0 && rgba[p + 3] === 255)
      flags[n] = guide.classify(x + i * step, y + j * step, step);
  }
  const queue = new Int32Array(flags.length);
  // Process one exterior-connected component at a time. A cropped sliver at
  // a tile edge may be fringe while its witness is farther inside the tile.
  const visitEdge = (index: number) => {
    if (flags[index] === 0) return;
    let tail = 0, head = 0, witness = false;
    const enqueue = (n: number) => {
      const flag = flags[n];
      if (!flag) return;
      if (flag === 2) witness = true;
      flags[n] = 0;
      queue[tail++] = n;
    };
    enqueue(index);
    while (head < tail) {
      const n = queue[head++], u = n % width;
      if (n >= width) enqueue(n - width);
      if (n + width < flags.length) enqueue(n + width);
      if (u) enqueue(n - 1);
      if (u + 1 < width) enqueue(n + 1);
    }
    if (witness) for (let i = 0; i < tail; i++) setBit(bits, queue[i]);
  };
  for (let i = 0; i < width; i++) { visitEdge(i); visitEdge((height - 1) * width + i); }
  for (let j = 1; j < height - 1; j++) { visitEdge(j * width); visitEdge((j + 1) * width - 1); }
  const border: number[] = [];
  if (step > 1 && bits.some(Boolean)) for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const n = j * width + i, k = n * 4;
    const rgb = rgba[k] << 16 | rgba[k + 1] << 8 | rgba[k + 2];
    if (!rgb || rgba[k + 3] !== 255) continue;
    let touchesSky = false;
    for (let v = Math.max(0, j - 1); !touchesSky && v <= Math.min(height - 1, j + 1); v++)
      for (let u = Math.max(0, i - 1); u <= Math.min(width - 1, i + 1); u++)
        if (bitAt(bits, v * width + u)) { touchesSky = true; break; }
    if (touchesSky) border.push(n, rgb);
  }
  return { bits, width, height, border: Uint32Array.from(border) };
}

export type SkyCoverage = { alpha: Uint8Array; foreground: Map<number, number> };

// MapCap filters the original foreground against black at reduced DZI
// levels. It already contains the foreground's weighted contribution.
// Add only the missing sky light, then draw the recomposed pixel as opaque.
export function restoreCaptureEdges(pixels: Uint8ClampedArray, coverage: SkyCoverage) {
  for (const [i, rgb] of coverage.foreground) {
    const k = 4 * i, fraction = coverage.alpha[i] / 255;
    pixels[k] = (rgb >>> 16) + pixels[k] * fraction;
    pixels[k + 1] = ((rgb >>> 8) & 255) + pixels[k + 1] * fraction;
    pixels[k + 2] = (rgb & 255) + pixels[k + 2] * fraction;
    pixels[k + 3] = 255;
  }
  return pixels;
}

type Capture = {
  url: string; origin: string; left: number; top: number; width: number; height: number;
  tileSize: number; overlap: number; maxLevel: number;
};

const guides = new Map<SkyMode, Promise<SkyGuide>>();
export function loadSkyGuide(mode: SkyMode) {
  let result = guides.get(mode);
  if (!result) {
    result = (async () => {
      const response = await fetch(archives[mode]);
      if (!response.ok || !response.body) throw new Error('Sky guide unavailable');
      return new SkyGuide(await new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
    })();
    guides.set(mode, result);
    void result.catch(() => guides.delete(mode));
  }
  return result;
}

export async function loadSkyMask(mode: SkyMode, options: { light?: boolean; versions?: Record<string, string> } = {}) {
  const guide = await loadSkyGuide(mode), mapName = skyMapNames[mode];
  const captures: Capture[] = getTileData(mapName).filter(({ url }) => !options.light || /-middle\./.test(url))
    .map(({ url, dziContent }) => {
      const d = JSON.parse(dziContent).Image, width = +d.Size.Width, height = +d.Size.Height;
      return { url: url.replace(/\.dzi$/, '_files/'), origin: new URL(url).origin, left: +d.TopLeft.X, top: +d.TopLeft.Y,
        width, height, tileSize: +d.TileSize, overlap: +d.Overlap, maxLevel: Math.ceil(Math.log2(Math.max(width, height))) };
    });
  const cache = new Map<string, Promise<CapturedMask>>();
  const lifetime = new AbortController();
  const intersects = (x: number, y: number, w: number, h: number) => guide.intersects(x, y, w, h) &&
    captures.some(c => x < c.left + c.width && x + w > c.left && y < c.top + c.height && y + h > c.top);

  function tile(c: Capture, level: number, tx: number, ty: number, version: string) {
    const url = `${c.url}${level}/${tx}_${ty}.webp?v=${encodeURIComponent(version)}`;
    let result = cache.get(url);
    if (result) { cache.delete(url); cache.set(url, result); return result; }
    result = (async () => {
      const res = await fetch(url, { signal: lifetime.signal });
      if (!res.ok) throw new Error('Captured sky tile unavailable: ' + res.status);
      const image = await createImageBitmap(await res.blob());
      try {
        const step = 2 ** (c.maxLevel - level), left = tx * c.tileSize - (tx ? c.overlap : 0),
          top = ty * c.tileSize - (ty ? c.overlap : 0);
        const w = Math.min(Math.ceil(c.width / step), (tx + 1) * c.tileSize + c.overlap) - left;
        const h = Math.min(Math.ceil(c.height / step), (ty + 1) * c.tileSize + c.overlap) - top;
        // Mapcap's stitcher rounds the *world-space* bounds at each mip. At
        // levels below 1:512 the final tile can have one trailing sample
        // beyond the descriptor geometry. OSD draws only its source bounds.
        const paddedW = Math.min(Math.ceil((c.left + c.width) / step) - Math.floor(c.left / step),
          (tx + 1) * c.tileSize + c.overlap) - left;
        const paddedH = Math.min(Math.ceil((c.top + c.height) / step) - Math.floor(c.top / step),
          (ty + 1) * c.tileSize + c.overlap) - top;
        if ((image.width !== w && image.width !== paddedW) || (image.height !== h && image.height !== paddedH))
          throw new Error('Unexpected sky capture tile size');
        const canvas = new OffscreenCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) throw new Error('Cannot read captured sky tile');
        ctx.drawImage(image, 0, 0);
        return capturedSkyMask(guide, c.left + left * step, c.top + top * step, step, w, h,
          ctx.getImageData(0, 0, w, h).data);
      } finally { image.close(); }
    })();
    cache.set(url, result);
    void result.catch(() => { if (cache.get(url) === result) cache.delete(url); });
    // Each cached entry retains one bit per original capture sample.
    if (cache.size > 64) cache.delete(cache.keys().next().value!);
    return result;
  }

  // Only mixed silhouettes need finer samples. Across a tile boundary the
  // DZI overlap supplies the same neighbors. An overview uses the already
  // loaded guide so zooming out cannot fan out into native tile requests.
  async function refine(c: Capture, level: number, tx: number, ty: number, version: string,
    mask: CapturedMask, signal?: AbortSignal) {
    const edge = new Map<number, number>();
    if (!mask.border.length) return edge;
    const step = 2 ** (c.maxLevel - level), size = c.tileSize;
    const useGuide = step >= guide.step * 2;
    const samples = useGuide ? step / guide.step : Math.min(4, step);
    const originX = tx * size - (tx ? c.overlap : 0), originY = ty * size - (ty ? c.overlap : 0);
    const children = new Map<string, CapturedMask | null>();
    for (let k = 0; k < mask.border.length; k += 2) {
      const n = mask.border[k], x = originX + n % mask.width, y = originY + Math.floor(n / mask.width);
      // Only the core of this DZI tile is copied into the output.
      if (x < tx * size || x >= (tx + 1) * size || y < ty * size || y >= (ty + 1) * size) continue;
      const sx = x * samples, sy = y * samples;
      let total = 0, count = 0;
      if (useGuide) {
        const wx = c.left + x * step, wy = c.top + y * step;
        const nx = Math.min(samples, Math.ceil((c.left + c.width - wx) / guide.step));
        const ny = Math.min(samples, Math.ceil((c.top + c.height - wy) / guide.step));
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          total++;
          if (guide.classify(wx + i * guide.step, wy + j * guide.step, guide.step) === 2) count++;
        }
      } else {
        const cx = Math.floor(sx / size), cy = Math.floor(sy / size), key = cx + ',' + cy;
        let child = children.get(key);
        if (child === undefined) {
          signal?.throwIfAborted();
          try { child = await tile(c, level + Math.log2(samples), cx, cy, version); }
          catch { lifetime.signal.throwIfAborted(); child = null; }
          children.set(key, child);
        }
        if (!child) continue;
        const px = sx % size + (cx ? c.overlap : 0), py = sy % size + (cy ? c.overlap : 0);
        for (let j = py; j < Math.min(py + samples, child.height); j++)
          for (let i = px; i < Math.min(px + samples, child.width); i++) {
            count += bitAt(child.bits, j * child.width + i);
            total++;
          }
      }
      if (count) edge.set(n, (Math.min(254, Math.round(255 * count / total)) * 0x1000000) + mask.border[k + 1]);
    }
    return edge;
  }

  return {
    intersects,
    dispose() { lifetime.abort(); cache.clear(); },
    async raster(x: number, y: number, w: number, h: number, step: number, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const power = Math.log2(step);
      if (!Number.isInteger(power) || power < 0 || !Number.isInteger(w) || !Number.isInteger(h) || w < 0 || h < 0)
        throw new Error('Invalid sky tile geometry');
      const alpha = new Uint8Array(w * h), foreground = new Map<number, number>();
      const result = { alpha, foreground };
      if (!intersects(x, y, w * step, h * step)) return result;
      const versions = options.versions ?? getCachedMapVersions(mapName);
      const seen = new Uint8Array(Math.ceil(w * h / 8));
      // In the one-chunk overlap both captures must permit the sky.
      for (const c of captures) {
        const size = c.tileSize, level = c.maxLevel - power;
        if (level < 0) continue;
        const minU = Math.floor((Math.max(x, c.left) - c.left) / step),
          maxU = Math.ceil((Math.min(x + w * step, c.left + c.width) - c.left) / step);
        const minV = Math.floor((Math.max(y, c.top) - c.top) / step),
          maxV = Math.ceil((Math.min(y + h * step, c.top + c.height) - c.top) / step);
        if (maxU <= minU || maxV <= minV) continue;
        const jobs: Promise<void>[] = [];
        for (let ty = Math.floor(minV / size); ty < Math.ceil(maxV / size); ty++) {
          for (let tx = Math.floor(minU / size); tx < Math.ceil(maxU / size); tx++) {
            jobs.push(tile(c, level, tx, ty, versions[c.origin]).then(async mask => {
              signal?.throwIfAborted();
              const edges = await refine(c, level, tx, ty, versions[c.origin], mask, signal);
              const left = tx * size, top = ty * size, ox = tx ? c.overlap : 0, oy = ty ? c.overlap : 0;
              for (let v = Math.max(minV, top); v < Math.min(maxV, top + size); v++) {
                for (let u = Math.max(minU, left); u < Math.min(maxU, left + size); u++) {
                  const src = (v - top + oy) * mask.width + (u - left + ox);
                  const mix = edges.get(src);
                  const cover = bitAt(mask.bits, src) ? 255 : mix === undefined ? 0 : mix >>> 24;
                  const px = (c.left + u * step - x) / step, py = (c.top + v * step - y) / step;
                  // At distant zooms the DZI origin can fall between output
                  // samples. Cover both touched samples so a landmark survives.
                  for (let j = Math.max(0, Math.floor(py)); j < Math.min(h, Math.ceil(py + 1)); j++) {
                    for (let i = Math.max(0, Math.floor(px)); i < Math.min(w, Math.ceil(px + 1)); i++) {
                      const dst = j * w + i;
                      if (bitAt(seen, dst) && alpha[dst] <= cover) continue;
                      setBit(seen, dst);
                      alpha[dst] = cover;
                      if (mix !== undefined) foreground.set(dst, mix & 0xffffff);
                      else if (foreground.size) foreground.delete(dst);
                    }
                  }
                }
              }
            }));
          }
        }
        await Promise.all(jobs);
      }
      return result;
    },
  };
}
