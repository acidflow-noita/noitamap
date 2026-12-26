/*!
 * Adapted from noita-telescope-vm/js/gl/engine_resources.js.
 * MIT License
 *
 * Copyright (c) 2026 Lymm
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { BIOME_ENGINE, WANG_PARAMS_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { CAVES_SETUP, getModifierGrid, bitmapNoiseNodeOffset } from 'noita-telescope-full-pixels/engine_resolve/bitmap_caves.js';
import { buildEngineLattice } from 'noita-telescope-full-pixels/engine_resolve/lattice_builder.js';
import { FILL_LAYER_COLORS } from 'noita-telescope-full-pixels/generator_config.js';
import { NollaPrng } from '../worldgen/nolla';
import { BIOME_MAP_HEIGHT } from './terrain-metadata';
import { sineTable } from './terrain-cave-cache';
import type { caveWalker } from './cave-walker';

const TOPO2 = 1 << 8, FALLBACK = 2 << 8;
const chunkByColor = new Map<number, number>();
for (let slot = 0; slot < BIOME_ENGINE.length; slot++) {
  const b = BIOME_ENGINE[slot];
  // Empty topology-zero biomes still need their stand-in fills (notably
  // temple brick). Scene-only rooms must stay empty, even at noisy edges.
  const empty = b.paintsNothing || (b.topo === 0 && b.bands.length === 0);
  const fill = empty && !b.paintsNothing && FILL_LAYER_COLORS.has(b.color);
  const mode = !b.supported || fill ? FALLBACK : b.topo === 2 ? TOPO2 : 0;
  chunkByColor.set(b.color, slot | mode | (b.noiseBiomeEdges ? 1 << 10 : 0) | (empty && !fill ? 1 << 11 : 0));
}

/** The only per-plane mode decision is whether a Wang lattice covers the
 * topology-two cell. Higher bits preserve the edge-noise and no-paint flags. */
export function buildPlaneEngineChunks(pixels: ArrayLike<number>, covered: Uint8Array, count = pixels.length) {
  const chunk = new Uint16Array(count);
  for (let i = 0; i < count; i++) {
    const code = chunkByColor.get(pixels[i] & 0xffffff) ?? FALLBACK;
    chunk[i] = (code & TOPO2) && !covered[i] ? (code ^ TOPO2) | FALLBACK : code;
  }
  return chunk;
}

export function buildEngineResources(layers: readonly unknown[], biomeData: object, config: object, width: number) {
  const height = BIOME_MAP_HEIGHT, lattice = buildEngineLattice(layers, config, width, height);
  const { pixels } = biomeData as { pixels: ArrayLike<number> };
  const chunk = buildPlaneEngineChunks(pixels, lattice.chunkCovered, width * height);
  return { lattice, chunk, width, height };
}

/** Seed constructor plus two draws. The engine rounds the unit value AND
 * its scaled single-precision product before the final double subtraction. */
export function surfaceNoisePhase(seed: number) {
  const rng = new NollaPrng(seed >= 2147483646 ? seed * .5 : seed);
  rng.Next();
  rng.Next();
  return Math.fround(Math.fround(rng.Seed * 2 ** -31) * 200000) - 100000;
}

const gridKeys = Object.keys(CAVES_SETUP).sort();
const width = 512, stride = width * 4, topo = 48 * 4;
const kinds: Record<string, number> = { none: 0, const: 1, empty: 2, grid: 3 };

/** The shader reads only the first 54 RGBA texels of each biome row.
 * Retain that compact prefix across seeds, plus one full Wang sampler row.
 * Only empty bitmap nodes need their seed offset patched before upload. */
function engineRows() {
  const rows = [], offsets = [];
  for (let slot = 0; slot < BIOME_ENGINE.length; slot++) {
    const b = BIOME_ENGINE[slot], row = new Float32Array(topo + 24);
    row.set([b.setMin, b.setMax, b.bands.length]);
    for (let i = 0; i < b.bands.length; i++) {
      const band = b.bands[i], rare = band.rare;
      const flags = (band.limY ? 1 : 0) | (band.addP ? 2 : 0) | (rare ? 4 : 0) |
        (rare?.perlin ? 8 : 0) | (rare?.polka ? 16 : 0) | (rare?.boxed ? 32 : 0);
      row.set([band.min, band.max, band.limY?.[0] ?? -1e30, band.limY?.[1] ?? 1e30,
        band.mat, flags, band.addP?.[0] ?? 0, band.addP?.[1] ?? 0], 4 + i * 20);
      if (rare) row.set([rare.sx, rare.sy, rare.ox, rare.oy, rare.plo, rare.phi,
        rare.prob, rare.rmin, rare.rmax], 12 + i * 20);
    }
    const c = b.t0, empty = c.modKind === 'empty';
    const flags = (c.insideFBM ? 1 : 0) | (c.insideSquared ? 2 : 0) |
      (c.insideClamped ? 4 : 0) | (c.insideScaled ? 8 : 0);
    row.set([c.edge, c.startY, c.endY, c.freq, c.low, c.high, c.slopeStartX, c.slopeDelta,
      c.multGradient, c.multPerlin, c.insideAddValue, c.noiseType,
      c.insideScaleX, c.insideScaleY, c.insideOffX, c.insideOffY,
      flags, c.insideScaleMin, c.insideScaleMax, c.insideNoiseType ?? 5,
      kinds[c.modKind] ?? 3, empty ? 0 : c.modValue, c.gridKey ? gridKeys.indexOf(c.gridKey) : -1], topo);
    if (empty) offsets.push(slot * stride + topo + 21);
    rows.push(row);
  }
  const wang = new Float32Array(stride);
  for (let i = 0; i < Math.min(width, WANG_PARAMS_BY_ID.length); i++) wang.set(WANG_PARAMS_BY_ID[i], i * 4);
  rows.push(wang);
  return { rows, offsets };
}

let template: ReturnType<typeof engineRows> | undefined;
export function buildEngineTable(seed = 0) {
  const { rows, offsets } = template ??= engineRows();
  const data = new Float32Array(rows.length * stride);
  for (let i = 0; i < rows.length; i++) data.set(rows[i], i * stride);
  if (offsets.length) {
    const noise = bitmapNoiseNodeOffset(seed);
    for (const offset of offsets) data[offset] = noise;
  }
  return { width, height: rows.length, data };
}

/** The minimum WebGL2 sampler count leaves no spare units. Stack pairs of
 * 512 x 256 cave grids below the 1024 x 512 CPU sine-hash lookup. */
export function buildSinHashAndGrids(seed: number, walk?: ReturnType<typeof caveWalker>, sines = sineTable()) {
  const width = 1024, height = 512 + Math.ceil(gridKeys.length / 2) * 256;
  const data = new Float32Array(width * height);
  data.set(sines);
  for (let i = 0; i < gridKeys.length; i++) {
    const grid = getModifierGrid(seed, gridKeys[i], walk);
    if (grid.W !== 512 || grid.H !== 256 || grid.data.length !== 512 * 256)
      throw Error('Invalid terrain modifier grid');
    const start = (512 + (i >> 1) * 256) * width + (i & 1) * 512;
    for (let y = 0; y < 256; y++) data.set(grid.data.subarray(y * 512, (y + 1) * 512), start + y * width);
  }
  return { width, height, data };
}
