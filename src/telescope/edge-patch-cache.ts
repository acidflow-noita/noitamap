import { readWorldParts } from './prepared-world-cache';
import { touchTerrainBudget } from './terrain-frame-cache';
import { WORLD_HEIGHT, WORLD_TOP } from './terrain-metadata';

export type EdgeBounds = { left: number; top: number; right: number; bottom: number };
export type EdgePixels = { colors: Uint32Array; positions?: Uint16Array };
// Four patches cover a Noita chunk and fit 16-bit pixel positions.
export const edgeSize = 256;
export const nativeAreaBudget = 512 * 128 * 128;
const worldBand = { left: -Infinity, top: WORLD_TOP - WORLD_HEIGHT, right: Infinity, bottom: WORLD_TOP + 2 * WORLD_HEIGHT };

/** Fade the one-pixel edge texture by its footprint on the actual canvas.
 * A world-area limit alone leaves full-strength snow speckles on smaller
 * screens. Keep the separate cost ceiling for very large displays. */
export function edgeDetailWeight(area: EdgeBounds, width: number, height: number, bounds = worldBand,
  wide = !touchTerrainBudget()) {
  const w = Math.min(bounds.right, area.right) - Math.max(bounds.left, area.left);
  const h = Math.min(bounds.bottom, area.bottom) - Math.max(bounds.top, area.top);
  if (!(w > 0 && h > 0)) return 0;
  const pixels = w * h;
  if (!wide) {
    const full = Math.max(nativeAreaBudget, width * height);
    return Math.max(0, Math.min(1, (1.125 - pixels / full) * 8));
  }
  const pitch = Math.max(w / width, h / height);
  if (!(pitch < 2.5)) return 0;
  const full = Math.max(2 * nativeAreaBudget, width * height);
  const end = Math.max(6 * nativeAreaBudget, 1.125 * full);
  if (pixels >= end) return 0;
  const budget = pixels <= full ? 1 :
    (Math.sqrt(end) - Math.sqrt(pixels)) / (Math.sqrt(end) - Math.sqrt(full));
  const t = Math.min(budget, 2.5 - pitch);
  return t * t * (3 - 2 * t);
}

/** Use the same world-pixel budget for read-ahead and live display. The
 * horizontal world coverage is only known for certain on the live pass. */
export function edgePatchRegion(area: EdgeBounds, displayWidth: number, displayHeight: number, bounds = worldBand,
  wide = !touchTerrainBudget()) {
  if (!(area.left < area.right && area.top < area.bottom)) return;
  const left = Math.max(bounds.left, Math.floor(area.left / edgeSize) * edgeSize);
  const top = Math.max(bounds.top, Math.floor(area.top / edgeSize) * edgeSize);
  const right = Math.min(bounds.right, Math.ceil(area.right / edgeSize) * edgeSize);
  const bottom = Math.min(bounds.bottom, Math.ceil(area.bottom / edgeSize) * edgeSize);
  if (left >= right || top >= bottom || !(edgeDetailWeight(area, displayWidth, displayHeight, bounds, wide) > 0)) return;
  return { left, top, right, bottom };
}

type Parts = Map<string, EdgePixels | null>;
type Opening = { world: string; prefix: string; region: EdgeBounds; data: Promise<Parts>; release(): void };
const openings = new WeakMap<object, Opening>();

/** A validated cached generation header arrives before its large POI pages.
 * Request the present camera's edges while those pages and GPU textures load.
 * This never starts a worker, computes pixels, or publishes any artwork. */
export function primeEdgePatches(owner: object, world: string, prefix: string, signal: AbortSignal,
  area: EdgeBounds, width: number, height: number) {
  if (signal.aborted || !world || !prefix || typeof indexedDB === 'undefined') return;
  const region = edgePatchRegion(area, width, height);
  if (!region) return;
  const { left, top, right, bottom } = region;
  const pixels = (right - left) * (bottom - top);
  // Avoid speculative reads for pathological coordinates and huge displays.
  // Their ordinary visible patch preparation still handles the whole view.
  if (!(pixels > 0 && pixels <= nativeAreaBudget * 2) ||
      ![left, top, right, bottom].every(Number.isSafeInteger)) return;
  const keys = [];
  for (let y = top; y < bottom; y += edgeSize)
    for (let x = left; x < right; x += edgeSize) keys.push(x + ',' + y);
  openings.get(owner)?.release();
  const data = readWorldParts<EdgePixels | null>(world, prefix, keys).catch(() => new Map<string, EdgePixels | null>());
  const opening: Opening = { world, prefix, region, data, release() {
    signal.removeEventListener('abort', opening.release);
    if (openings.get(owner) === opening) openings.delete(owner);
  } };
  openings.set(owner, opening);
  signal.addEventListener('abort', opening.release, { once: true });
  return opening.release;
}

/** Adopt only the matching camera's request. Empty and partial reads pass
 * through so missing detail uses the same native resolver as a cold seed. */
export function takeEdgePatches(owner: object, world: string, prefix: string, region: EdgeBounds) {
  const opening = openings.get(owner);
  if (!opening) return;
  opening.release();
  const saved = opening.region;
  if (opening.world !== world || opening.prefix !== prefix ||
      saved.left !== region.left || saved.top !== region.top || saved.right !== region.right || saved.bottom !== region.bottom) return;
  return opening.data;
}
