/**
 * Adapted from noita-telescope-vm/js/engine_resolve/bitmap_caves.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { tryNativeModifierGrid } from '../../telescope/cave-walker';
import { CAVES_SETUP, type CaveSettings } from './cave-settings';
import { CAVE_UNIT, generateCaves, nextCaveState, type CaveGrid, type CaveWalk } from './cave-walk';
import { ComputeMagicValueFromDoubles } from './simplex';

export { CAVES_SETUP };

const F = Math.fround;
export function minstdSeedAndStep(seed: number) {
  return nextCaveState(Math.trunc(seed >= 2147483646 ? seed * .5 : seed));
}

function seedDraw(worldSeed: number, index: number) {
  let s = minstdSeedAndStep(worldSeed >>> 0);
  for (let i = 0; i < index; i++) s = nextCaveState(s);
  return Math.trunc(s * CAVE_UNIT * 4294967295) >>> 0;
}

export const gridSeedFromWorldSeed = (worldSeed: number) => seedDraw(worldSeed, 5);

// Bound each realm to two complete sets. A row lookup never allocates a
// concatenated seed key, even during repeated CPU samples of the same cave.
const grids = new Map<number, Map<string, CaveGrid>>();
const offsets = new Map<number, number>();
function remember<T>(cache: Map<number, T>, seed: number, value: T) {
  if (cache.size >= 2) cache.delete(cache.keys().next().value!);
  cache.set(seed, value);
  return value;
}

export function bitmapNoiseNodeOffset(worldSeed: number) {
  const hit = offsets.get(worldSeed);
  if (hit !== undefined) return hit;
  const t = nextCaveState(minstdSeedAndStep(seedDraw(worldSeed, 6)));
  return remember(offsets, worldSeed, F(F(F(F(t) * F(4.656613e-10)) * 200000) - 100000));
}

function newGrid(cfg: CaveSettings): CaveGrid {
  return {
    W: cfg.sizeX, H: cfg.sizeY,
    data: new Float32Array(cfg.sizeX * cfg.sizeY),
    node94: F(F(cfg.sizeX) * .5 / .1),
  };
}

export function generateGridFromState(key: string, seed: number) {
  if (!Object.hasOwn(CAVES_SETUP, key)) throw Error('Unknown cave grid');
  const cfg = CAVES_SETUP[key], grid = newGrid(cfg);
  grid.data.fill(1);
  generateCaves(cfg, grid, { s: seed });
  return grid;
}

export function getModifierGrid(worldSeed: number, key: string, walk?: CaveWalk) {
  let set = grids.get(worldSeed);
  const hit = set?.get(key);
  if (hit) return hit;
  if (!Object.hasOwn(CAVES_SETUP, key)) return null;
  const cfg = CAVES_SETUP[key], grid = newGrid(cfg);
  const random = { s: minstdSeedAndStep(gridSeedFromWorldSeed(worldSeed)) };
  // The full native path overwrites every pixel, so the initial fill is
  // only necessary for older kernels, custom profiles and the JS fallback.
  if (!tryNativeModifierGrid(cfg, grid, random)) {
    grid.data.fill(1);
    generateCaves(cfg, grid, random, walk);
  }
  set ??= remember(grids, worldSeed, new Map<string, CaveGrid>());
  set.set(key, grid);
  return grid;
}

const wrap = (value: number, size: number) => ((value % size) + size) % size;
const smooth = (fraction: number) => F((3 - 2 * fraction) * fraction * fraction);
const blend = (a: number, b: number, w: number) => F(a + F(w * F(b - a)));

export function sampleModifier(grid: CaveGrid, wx: number, wy: number) {
  const { W, H, data, node94 } = grid;
  const x = F(F(wx * .49162514 + node94) * F(.1));
  const y = F(F(node94 * 6.86035959282328e-7 + wy * .49162514) * F(.1));
  const ix = Math.floor(x), iy = Math.floor(y);
  const sx = smooth(x - ix), sy = smooth(y - iy);
  const left = W === 512 ? ix & 511 : wrap(ix, W);
  const top = H === 256 ? iy & 255 : wrap(iy, H);
  const right = left === W - 1 ? 0 : left + 1;
  const bottom = top === H - 1 ? 0 : (top + 1) * W, row = top * W;
  const a = blend(data[row + left], data[row + right], sx);
  const b = blend(data[bottom + left], data[bottom + right], sx);
  const value = blend(a, b, sy);
  if (!(value < 1)) return value;
  const edge = F(ComputeMagicValueFromDoubles(x, y));
  return F(value + edge * F(F(1 - value) * F(.495)));
}
