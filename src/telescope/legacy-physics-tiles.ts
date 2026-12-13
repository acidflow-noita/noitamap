import chasmTiles from './legacy-chasm-tiles.json';
import type { BakedDziPlacement } from './baked-dzi-loader';
import type { TileSource } from 'openseadragon';
import { reduceRgba2 } from './rgba-reduction.js';
import type { LegacyPhysicsShape } from './scale-stones';

type Rect = { x: number; y: number; w: number; h: number };
type Patch = Rect & { data: Uint8ClampedArray<ArrayBuffer> };
type ReadRegion = (level: number, area: Rect) => Promise<Patch>;
type ShapeSource = Pick<TileSource, 'maxLevel' | 'getLevelScale' | 'getTileWidth' | 'getTileHeight' | 'tileOverlap'> & {
  dimensions: { x: number; y: number };
};
type Placement = { x: number; y: number; width: number };
type ColorPatch = Rect & { rgb: Uint8Array };

/** Retire each entry in legacy-chasm-tiles.json when its publication is
 * no longer served. The 2026-12-04 Nightmare and Dec 12–13 NG+1 bakes
 * painted five nonexistent pickups into opaque terrain. Re-rendering those
 * regions with the archived seed, calendar and CPU renderer, then layering
 * the old sprites, reproduced the published lossless WebPs exactly. Only
 * the Dec 13 NG+1 world can move unchanged into the previous-daily slot.
 * Both the DZI and its index must come from the same approved origin.
 *
 * Each smaller level uses reduceRgba2 with untouched neighbors from the
 * verified source tiles. The table stores a pair of opaque RGB triples per
 * texel (published, corrected), or six zero bytes for an unchanged texel. */
export function legacyChasmPatches(source: ShapeSource, at: BakedDziPlacement) {
  const index = at.tileIndex;
  if (!index || at.pvt !== undefined || at.y !== -31744 || index.width !== at.width ||
      index.height !== 73728 || index.tileSize !== 512) return;
  const archive = chasmTiles.find(t => t.publication === at.publication && t.index === index.sha256 &&
    t.pw === at.pw && t.x === at.x && t.width === at.width && t.bust === at.bust &&
    t.origins.some(origin => at.dziUrl === origin + '/map.dzi' &&
      index.url === origin + '/tile-hashes-' + t.index + '.bin'));
  if (!archive || source.maxLevel !== 17 || source.tileOverlap !== 2 || source.dimensions.x !== index.width ||
      source.dimensions.y !== index.height || source.getTileWidth(17) !== 512 || source.getTileHeight(17) !== 512) return;
  const levels = new Map<number, ColorPatch[]>();
  for (const { level, x, y, w, rgb } of archive.regions) {
    const bytes = Uint8Array.from(atob(rgb), c => c.charCodeAt(0));
    const patches = levels.get(level) ?? [];
    patches.push({ x, y, w, h: bytes.length / (6 * w), rgb: bytes });
    levels.set(level, patches);
  }
  return levels;
}

function restoreOpaquePixels(tile: Rect, parts: ColorPatch[], ctx: CanvasRenderingContext2D) {
  const ready = [];
  for (const part of parts) {
    const r = intersection(tile, part);
    if (!r) continue;
    const left = r.x - tile.x, top = r.y - tile.y;
    let image: ImageData;
    try { image = ctx.getImageData(left, top, r.w, r.h); }
    catch { return; } // Restricted readback leaves the original image intact.
    const { data } = image, { rgb } = part;
    for (let y = 0; y < r.h; y++) for (let x = 0; x < r.w; x++) {
      const src = 6 * ((r.y - part.y + y) * part.w + r.x - part.x + x), dst = 4 * (y * r.w + x);
      if (!(rgb[src] | rgb[src + 1] | rgb[src + 2] | rgb[src + 3] | rgb[src + 4] | rgb[src + 5])) continue;
      if (data[dst + 3] !== 255 || data[dst] !== rgb[src] ||
          data[dst + 1] !== rgb[src + 1] || data[dst + 2] !== rgb[src + 2]) return;
      data.set(rgb.subarray(src + 3, src + 6), dst);
    }
    ready.push({ image, left, top });
  }
  // Publish only if all affected samples still match the original tile.
  for (const { image, left, top } of ready) ctx.putImageData(image, left, top);
}

function intersection(a: Rect, b: Rect): Rect | undefined {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x, h = Math.min(a.y + a.h, b.y + b.h) - y;
  if (w > 0 && h > 0) return { x, y, w, h };
}

function copyPatch(dst: Patch, src: Patch): void {
  const overlap = intersection(dst, src);
  if (!overlap) return;
  for (let y = overlap.y; y < overlap.y + overlap.h; y++) {
    const start = ((y - src.y) * src.w + overlap.x - src.x) * 4;
    dst.data.set(src.data.subarray(start, start + overlap.w * 4), ((y - dst.y) * dst.w + overlap.x - dst.x) * 4);
  }
}

/** Repair the decoded DZI before either OSD drawer can sample the sprite.
 * Rebuild only the affected parent texels from the next finer level. This
 * retains neighboring terrain when a coarse texel mixes the sprite and scene. */
export function createPhysicsTileRepair(source: ShapeSource, at: Placement, shapes: LegacyPhysicsShape[], read: ReadRegion,
  colors?: Map<number, ColorPatch[]>) {
  const scale = source.dimensions.x / at.width;
  const byLevel = new Map<number, Rect[]>();
  const patches = new Map<string, Promise<Patch>>();

  function bounds(level: number) {
    let result = byLevel.get(level);
    if (result) return result;
    const s = scale * source.getLevelScale(level);
    result = shapes.map(shape => {
      const x = Math.floor((shape.x - at.x) * s), y = Math.floor((shape.y - at.y) * s);
      return { x, y, w: Math.ceil((shape.x + shape.w - at.x) * s) - x,
        h: Math.ceil((shape.y + shape.left.length - at.y) * s) - y };
    });
    byLevel.set(level, result);
    return result;
  }

  function nativeRuns(area: Rect, clear: (x: number, y: number, w: number, h: number) => void) {
    // Select source pixels by their centers, including when an archive uses a different density.
    const edge = (n: number) => Math.ceil(n * scale - 0.5);
    for (const shape of shapes) {
      for (let row = 0; row < shape.left.length; row++) {
        const x = edge(shape.x - at.x + shape.left[row]), y = edge(shape.y - at.y + row);
        const run = intersection(area, { x, y, w: edge(shape.x - at.x + shape.right[row]) - x,
          h: edge(shape.y - at.y + row + 1) - y });
        if (run) clear(run.x - area.x, run.y - area.y, run.w, run.h);
      }
    }
  }

  function patch(level: number, area: Rect): Promise<Patch> {
    // Two shapes can occupy the very same texel in an overview.
    const key = [level, area.x, area.y, area.w, area.h].join(',');
    let pending = patches.get(key);
    if (!pending) {
      pending = makePatch(level, area).catch(error => { patches.delete(key); throw error; });
      patches.set(key, pending);
    }
    return pending;
  }

  async function makePatch(level: number, area: Rect): Promise<Patch> {
    if (level === source.maxLevel) {
      const pixels = await read(level, area);
      nativeRuns(area, (x, y, w, h) => {
        for (let row = y; row < y + h; row++) pixels.data.fill(0, (row * area.w + x) * 4, (row * area.w + x + w) * 4);
      });
      return pixels;
    }
    const children = { x: area.x * 2, y: area.y * 2, w: area.w * 2, h: area.h * 2 };
    const affected = bounds(level + 1).filter(rect => intersection(rect, children));
    const exact = affected.find(rect => rect.x === children.x && rect.y === children.y && rect.w === children.w && rect.h === children.h);
    let pixels: Patch;
    if (exact) {
      pixels = await patch(level + 1, exact);
    } else {
      // The child footprint can end halfway through a parent texel. Read its unmodified siblings too.
      const [original, repaired] = await Promise.all([read(level + 1, children), Promise.all(affected.map(rect => patch(level + 1, rect)))]);
      for (const part of repaired) copyPatch(original, part);
      pixels = original;
    }
    const data = new Uint8ClampedArray(area.w * area.h * 4);
    reduceRgba2(pixels.data, children.w, children.h, data);
    return { ...area, data };
  }

  function tileArea(level: number, x: number, y: number): Rect {
    const w = source.getTileWidth(level), h = source.getTileHeight(level), pad = source.tileOverlap;
    const left = Math.max(0, x * w - pad), top = Math.max(0, y * h - pad);
    const s = source.getLevelScale(level);
    return { x: left, y: top, w: Math.min((x + 1) * w + pad, Math.ceil(source.dimensions.x * s)) - left,
      h: Math.min((y + 1) * h + pad, Math.ceil(source.dimensions.y * s)) - top };
  }

  return {
    affected(level: number, x: number, y: number) {
      const tile = tileArea(level, x, y);
      return bounds(level).some(rect => intersection(rect, tile)) || !!colors?.get(level)?.some(rect => intersection(rect, tile));
    },
    async apply(level: number, x: number, y: number, ctx: CanvasRenderingContext2D) {
      const tile = tileArea(level, x, y);
      if (level === source.maxLevel) {
        nativeRuns(tile, (dx, dy, w, h) => ctx.clearRect(dx, dy, w, h));
      } else {
        const parts = await Promise.all(bounds(level).filter(rect => intersection(rect, tile)).map(rect => patch(level, rect)));
        for (const part of parts) ctx.putImageData(new ImageData(part.data, part.w, part.h), part.x - tile.x, part.y - tile.y);
      }
      const changes = colors?.get(level);
      if (changes) restoreOpaquePixels(tile, changes, ctx);
    },
  };
}

/** Read just the small source region needed to reproduce a parent pixel.
 * Reuse the archive reader so versioning, checksum checks and disk caching still apply. */
export function bakedPhysicsRegionReader(source: TileSource, read: (url: string) => Promise<Blob>): ReadRegion {
  const loading = new Map<string, Promise<Blob>>();
  return async (level, area) => {
    const canvas = document.createElement('canvas');
    canvas.width = area.w; canvas.height = area.h;
    const ctx = canvas.getContext('2d')!;
    const s = source.getLevelScale(level), w = source.getTileWidth(level), h = source.getTileHeight(level);
    const inside = intersection(area, { x: 0, y: 0, w: Math.ceil(source.dimensions.x * s), h: Math.ceil(source.dimensions.y * s) });
    const reads: Promise<void>[] = [];
    if (inside) {
      for (let y = Math.floor(inside.y / h); y * h < inside.y + inside.h; y++) {
        for (let x = Math.floor(inside.x / w); x * w < inside.x + inside.w; x++) {
          const core = { x: x * w, y: y * h, w, h };
          const part = intersection(inside, core)!;
          const url = source.getTileUrl(level, x, y) as string;
          let blob = loading.get(url);
          if (!blob) {
            blob = read(url).finally(() => loading.delete(url));
            loading.set(url, blob);
          }
          const left = Math.max(0, core.x - source.tileOverlap), top = Math.max(0, core.y - source.tileOverlap);
          reads.push(blob.then(async bytes => {
            const image = await createImageBitmap(bytes, part.x - left, part.y - top, part.w, part.h);
            try { ctx.drawImage(image, part.x - area.x, part.y - area.y); } finally { image.close(); }
          }));
        }
      }
    }
    await Promise.all(reads);
    return { ...area, data: ctx.getImageData(0, 0, area.w, area.h).data };
  };
}
