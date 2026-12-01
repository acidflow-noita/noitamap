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
function setRange(bits: Uint8Array, start: number, end: number) {
  while (start < end && start % 8) setBit(bits, start++);
  bits.fill(255, start >>> 3, end >>> 3);
  for (let i = Math.max(start, end - end % 8); i < end; i++) setBit(bits, i);
}
const opaqueBlack = new Uint32Array(Uint8Array.of(0, 0, 0, 255).buffer)[0];
const templeNames = { 251: 'barren', 252: 'boss', 253: 'darkness', 254: 'potion_mimics' } as const;
export type SkyTempleName = typeof templeNames[keyof typeof templeNames];
export type SkyTempleRegion = Readonly<{ x: number; y: number; width: number; height: number; name: SkyTempleName }>;
type Temple = { name: SkyTempleName; u: number; v: number; width: number; cells: Uint8Array };

/** Exterior air in the displayed capture. Erased land is classified using
 * the populated capture, so a black coalmine does not become open sky. */
export class SkyGuide {
  readonly left: number;
  readonly top: number;
  readonly step: number;
  readonly width: number;
  readonly height: number;
  readonly templeRegions: readonly SkyTempleRegion[];
  private bits: Uint8Array;
  private removedLand: Uint8Array;
  private groups: Uint8Array;
  private stride: number;
  private temples = new Map<number, Temple>();
  private templeTop = Infinity;
  private templeBottom = -Infinity;
  constructor(data: ArrayBuffer) {
    const view = new DataView(data);
    if (view.getUint32(0) !== 0x534b5933) throw new Error('Invalid sky mask');
    this.left = view.getInt32(4, true); this.top = view.getInt32(8, true);
    this.step = view.getInt32(12, true);
    this.width = view.getInt32(16, true); this.height = view.getInt32(20, true);
    const fieldSize = this.width * this.height / 8;
    if (this.step !== 16 || this.width <= 0 || this.width % 8 || this.height <= 0 ||
        data.byteLength < 24 + 2 * fieldSize) throw new Error('Invalid sky mask dimensions');
    this.bits = new Uint8Array(data, 24, fieldSize);
    this.removedLand = new Uint8Array(data, 24 + fieldSize, fieldSize);
    this.stride = Math.ceil(this.width / group);
    this.groups = new Uint8Array(this.stride * Math.ceil(this.height / group));
    const rowBytes = this.width / 8;
    for (let y = 0; y < this.height; y++) {
      const row = y * rowBytes, dest = (y >>> 5) * this.stride;
      for (let x = 0; x < rowBytes; x++) {
        const byte = this.bits[row + x];
        this.groups[dest + (x >>> 2)] |= byte === 255 ? 1 : byte === 0 ? 2 : 3;
      }
    }
    // 0 = protected, 1 = mixed, 2 = wholly exterior. A coarse sky pixel
    // can span thousands of guide cells but only a few complete chunks.
    for (let i = 0; i < this.groups.length; i++) {
      const flags = this.groups[i];
      this.groups[i] = flags === 1 ? 2 : flags === 3 ? 1 : 0;
    }
    // One small, chunk-aligned record per captured sky temple and world.
    const regions: SkyTempleRegion[] = [];
    for (let p = 24 + 2 * fieldSize; p < data.byteLength;) {
      const u: number = (view.getInt32(p, true) - this.left) / this.step;
      const v: number = (view.getInt32(p + 4, true) - this.top) / this.step;
      const width = view.getUint16(p + 8, true), height = view.getUint16(p + 10, true);
      if (!width || !height || u % group || v % group || width % group || height % group ||
          u < 0 || v < 0 || u + width > this.width || v + height > this.height)
        throw new Error('Invalid temple mask dimensions');
      const name = templeNames[view.getUint8(p + 12) as keyof typeof templeNames];
      if (!name) throw new Error('Invalid sky temple biome');
      const cells = new Uint8Array(data, p + 13, width * height);
      const temple = {name, u, v, width, cells};
      regions.push({ x: this.left + u * this.step, y: this.top + v * this.step, width: width * this.step, height: height * this.step, name });
      for (let j = v; j < v + height; j += group) for (let i = u; i < u + width; i += group) {
        const block = (j >>> 5) * this.stride + (i >>> 5);
        this.temples.set(block, temple);
        this.groups[block] = 1;
      }
      this.templeTop = Math.min(this.templeTop, v);
      this.templeBottom = Math.max(this.templeBottom, v + height);
      p += 13 + cells.length;
    }
    this.templeRegions = regions;
  }

  private templeCell(u: number, v: number): number {
    if (v < this.templeTop || v >= this.templeBottom) return 0;
    const t = this.temples.get((v >>> 5) * this.stride + (u >>> 5));
    return t ? t.cells[(v - t.v) * t.width + u - t.u] : 0;
  }
  /** The biome at a world pixel, including air outside the temple drawing. */
  templeAt(x: number, y: number): SkyTempleName | undefined {
    const u = Math.floor((x - this.left) / this.step), v = Math.floor((y - this.top) / this.step);
    if (u < 0 || u >= this.width || v < this.templeTop || v >= this.templeBottom) return;
    return this.temples.get((v >>> 5) * this.stride + (u >>> 5))?.name;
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

  // 3 = authored opening, 2 = exterior witness, 1 = native silhouette, 0 = protected.
  classify(x: number, y: number, size: number): number {
    const u = Math.floor((x - this.left) / this.step), v = Math.floor((y - this.top) / this.step);
    if (u < 0 || u >= this.width || v < 0 || v >= this.height) return 0;
    if (size > this.step) {
      const endX = Math.ceil((x + size - this.left) / this.step), endY = Math.ceil((y + size - this.top) / this.step);
      if (endX > this.width || endY > this.height) return 0;
      let authored = false, exterior = true;
      for (let gy = v >>> 5; gy <= (endY - 1) >>> 5; gy++) {
        for (let gx = u >>> 5; gx <= (endX - 1) >>> 5; gx++) {
          const block = gy * this.stride + gx, state = this.groups[block];
          if (state === 2) continue;
          if (!state) return 0;
          const temple = this.temples.get(block);
          const x0 = Math.max(u, gx * group), x1 = Math.min(endX, (gx + 1) * group);
          const y0 = Math.max(v, gy * group), y1 = Math.min(endY, (gy + 1) * group);
          for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) {
            const cell = temple ? temple.cells[(j - temple.v) * temple.width + i - temple.u] : 0;
            if (cell === 2) return 0;
            if (cell === 1) authored = true;
            else if (!bitAt(this.bits, j * this.width + i)) {
              if (!temple) return 0;
              exterior = false;
            }
          }
        }
      }
      // The DZI pixel itself must still be entirely black to admit sky.
      return authored ? 3 : exterior ? 2 : 0;
    }
    const cell = this.templeCell(u, v);
    if (cell === 2) return 0;
    if (cell === 1) return 3;
    if (bitAt(this.bits, v * this.width + u)) return 2;
    // A coarse pixel containing a statue, its foliage or the player loses
    // the black air behind it when the DZI is downsampled. Let the native
    // silhouette decide connectivity throughout preserved scenery. Erased
    // land still needs an exterior witness from the populated capture.
    if (bitAt(this.removedLand, v * this.width + u)) return 0;
    return this.groups[(v >>> 5) * this.stride + (u >>> 5)] ? 1 : 0;
  }
}

type CapturedMask = {
  bits: Uint8Array; width: number; height: number;
  // Pairs of tile index and captured RGB for mixed edge candidates at reduced zoom.
  border: Uint32Array;
  // One entry per border pixel: -2 unexamined, -1 pure foreground, 0..254 sky fraction.
  edgeAlpha?: Int16Array;
};
/** Black is eligible if connected to the exterior, or to a known open
 * window in a temple. The capture supplies the fine silhouette in both cases. */
export function capturedSkyMask(guide: Pick<SkyGuide, 'classify'>, x: number, y: number, step: number,
  width: number, height: number, rgba: Uint8ClampedArray): CapturedMask {
  if (rgba.length !== 4 * width * height) throw new Error('Invalid captured pixel buffer');
  const flags = new Uint8Array(width * height), bits = new Uint8Array(Math.ceil(flags.length / 8));
  const packed = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, flags.length) : null;
  const black = (n: number) => packed ? packed[n] === opaqueBlack :
    (rgba[4*n] | rgba[4*n + 1] | rgba[4*n + 2]) === 0 && rgba[4*n + 3] === 255;
  let hasOpening = false, hasWitness = false, eligible = 0;
  if (guide instanceof SkyGuide && step > 0 && step < guide.step) {
    // At native zoom the same 16 × 16 guide cell covers 256 capture pixels.
    // Query it once, while retaining every individual captured silhouette pixel.
    for (let j = 0; j < height;) {
      const wy = y + j * step, gy = Math.floor((wy - guide.top) / guide.step);
      const endY = Math.min(height, Math.ceil((guide.top + (gy + 1) * guide.step - y) / step));
      for (let i = 0; i < width;) {
        const wx = x + i * step, gx = Math.floor((wx - guide.left) / guide.step);
        const endX = Math.min(width, Math.ceil((guide.left + (gx + 1) * guide.step - x) / step));
        const value = guide.classify(wx, wy, step);
        if (value) {
          const previous = eligible;
          for (let row = j; row < endY; row++) for (let n = row * width + i, end = row * width + endX; n < end; n++)
            if (black(n)) { flags[n] = value; eligible++; }
          if (eligible !== previous && value >= 2) { hasWitness = true; if (value === 3) hasOpening = true; }
        }
        i = endX;
      }
      j = endY;
    }
  } else {
    for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
      const n = j * width + i;
      if (!black(n)) continue;
      const value = guide.classify(x + i * step, y + j * step, step);
      flags[n] = value;
      if (value) eligible++;
      if (value >= 2) hasWitness = true;
      if (value === 3) hasOpening = true;
    }
  }
  if (!hasWitness || eligible === flags.length) {
    if (hasWitness) {
      bits.fill(255);
      if (flags.length % 8) bits[bits.length - 1] = (1 << (flags.length % 8)) - 1;
    }
    return { bits, width, height, border: new Uint32Array() };
  }
  // Queue horizontal spans, two indices each. A row contains at most
  // ceil(width / 2) disjoint spans. Large open patches need one per row.
  const queue = new Int32Array(2 * Math.ceil(width / 2) * height);
  // Process one exterior-connected component at a time. A cropped sliver at
  // a tile edge may be fringe while its witness is farther inside the tile.
  const visit = (index: number) => {
    if (flags[index] === 0) return;
    let tail = 0, head = 0, witness = false;
    const enqueue = (n: number) => {
      const row = Math.floor(n / width) * width;
      let start = n;
      while (start > row && flags[start - 1]) start--;
      let end = start;
      while (end < row + width && flags[end]) {
        if (flags[end] >= 2) witness = true;
        flags[end++] = 0;
      }
      queue[tail++] = start;
      queue[tail++] = end;
      return end;
    };
    enqueue(index);
    while (head < tail) {
      const start = queue[head++], end = queue[head++];
      if (start >= width) for (let n = start - width; n < end - width;)
        n = flags[n] ? enqueue(n) : n + 1;
      if (end + width <= flags.length) for (let n = start + width; n < end + width;)
        n = flags[n] ? enqueue(n) : n + 1;
    }
    if (witness) for (let i = 0; i < tail; i += 2) setRange(bits, queue[i], queue[i + 1]);
  };
  for (let i = 0; i < width; i++) { visit(i); visit((height - 1) * width + i); }
  for (let j = 1; j < height - 1; j++) { visit(j * width); visit((j + 1) * width - 1); }
  if (hasOpening) for (let n = 0; n < flags.length; n++) if (flags[n] === 3) visit(n);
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
    mask: CapturedMask, x0: number, y0: number, x1: number, y1: number, signal?: AbortSignal) {
    if (!mask.border.length) return;
    const edge = mask.edgeAlpha ??= new Int16Array(mask.border.length / 2).fill(-2);
    const step = 2 ** (c.maxLevel - level), size = c.tileSize;
    const useGuide = step >= guide.step * 2;
    const samples = useGuide ? step / guide.step : Math.min(4, step);
    const originX = tx * size - (tx ? c.overlap : 0), originY = ty * size - (ty ? c.overlap : 0);
    const children = new Map<string, CapturedMask | null>();
    for (let k = 0; k < mask.border.length; k += 2) {
      if (edge[k / 2] !== -2) continue;
      const n = mask.border[k], x = originX + n % mask.width, y = originY + Math.floor(n / mask.width);
      // Refine only the part of the parent actually requested. Failed child
      // reads stay unexamined and are retried on the next raster.
      if (x < x0 || x >= x1 || y < y0 || y >= y1) continue;
      const sx = x * samples, sy = y * samples;
      let total = 0, count = 0;
      if (useGuide) {
        const wx = c.left + x * step, wy = c.top + y * step;
        const nx = Math.min(samples, Math.ceil((c.left + c.width - wx) / guide.step));
        const ny = Math.min(samples, Math.ceil((c.top + c.height - wy) / guide.step));
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          total++;
          if (guide.classify(wx + i * guide.step, wy + j * guide.step, guide.step) >= 2) count++;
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
      edge[k / 2] = count ? Math.min(254, Math.round(255 * count / total)) : -1;
    }
  }

  return {
    intersects,
    templeRegions: guide.templeRegions,
    templeAt: (x: number, y: number) => guide.templeAt(x, y),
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
      const active = captures.filter(c => x < c.left + c.width && x + w * step > c.left &&
        y < c.top + c.height && y + h * step > c.top);
      const direct = active.length === 1 && (active[0].left - x) % step === 0 && (active[0].top - y) % step === 0;
      const seen = direct ? null : new Uint8Array(Math.ceil(w * h / 8));
      // In the one-chunk overlap both captures must permit the sky.
      for (const c of active) {
        const size = c.tileSize, level = c.maxLevel - power;
        if (level < 0) continue;
        const aligned = (c.left - x) % step === 0 && (c.top - y) % step === 0;
        // Before the second capture there are no competing pixels. An aligned
        // capture needs only a row copy and the sparse list of mixed edges.
        const copy = c === active[0] && aligned;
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
              const left = tx * size, top = ty * size, ox = tx ? c.overlap : 0, oy = ty ? c.overlap : 0;
              const x0 = Math.max(minU, left), x1 = Math.min(maxU, left + size);
              const y0 = Math.max(minV, top), y1 = Math.min(maxV, top + size);
              await refine(c, level, tx, ty, versions[c.origin], mask, x0, y0, x1, y1, signal);
              if (copy) {
                const dx = (c.left - x) / step, dy = (c.top - y) / step;
                for (let v = y0; v < y1; v++) {
                  let src = (v - top + oy) * mask.width + x0 - left + ox;
                  let dst = (v + dy) * w + x0 + dx;
                  if (seen) setRange(seen, dst, dst + x1 - x0);
                  for (let u = x0; u < x1; u++) alpha[dst++] = bitAt(mask.bits, src++) * 255;
                }
                if (mask.edgeAlpha) for (let k = 0; k < mask.border.length; k += 2) {
                  const cover = mask.edgeAlpha[k / 2];
                  if (cover < 0) continue;
                  const n = mask.border[k], u = left - ox + n % mask.width, v = top - oy + Math.floor(n / mask.width);
                  if (u < x0 || u >= x1 || v < y0 || v >= y1) continue;
                  const dst = (v + dy) * w + u + dx;
                  alpha[dst] = cover;
                  foreground.set(dst, mask.border[k + 1]);
                }
                return;
              }
              let edge = 0;
              for (let v = y0; v < y1; v++) {
                for (let u = x0; u < x1; u++) {
                  const src = (v - top + oy) * mask.width + (u - left + ox);
                  while (edge < mask.border.length && mask.border[edge] < src) edge += 2;
                  const mixed = mask.border[edge] === src ? mask.edgeAlpha![edge / 2] : -1;
                  const cover = mixed >= 0 ? mixed : bitAt(mask.bits, src) * 255;
                  const px = (c.left + u * step - x) / step, py = (c.top + v * step - y) / step;
                  // At distant zooms the DZI origin can fall between output
                  // samples. Cover both touched samples so a landmark survives.
                  for (let j = Math.max(0, Math.floor(py)); j < Math.min(h, Math.ceil(py + 1)); j++) {
                    for (let i = Math.max(0, Math.floor(px)); i < Math.min(w, Math.ceil(px + 1)); i++) {
                      const dst = j * w + i;
                      if (bitAt(seen!, dst) && alpha[dst] <= cover) continue;
                      setBit(seen!, dst);
                      alpha[dst] = cover;
                      if (mixed >= 0) foreground.set(dst, mask.border[edge + 1]);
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
