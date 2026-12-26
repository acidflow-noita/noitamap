/*!
 * Adapted from noita-telescope-vm/js/gl/chunk_textures.js.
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

import { BIOME_COLOR_TO_NAME, BIOME_COLORS_WITH_TILES, FILL_LAYER_COLORS, FILL_LAYER_MATERIALS }
  from 'noita-telescope-full-pixels/generator_config.js';
import { edgeNoiseOverlayExceptions, terrainFillColor, TILE_FOREGROUND_COLORS }
  from 'noita-telescope-full-pixels/image_processing.js';
import { biomeEdgeNoiseFlag } from 'noita-telescope-full-pixels/wobble_flags.js';
import { EDGE_NOISE } from 'noita-telescope-full-pixels/edge_noise.js';
import { PERM_CLASSIC, PERM_CUSTOM } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { BIOME_MAP_HEIGHT } from './terrain-metadata';
import { materialAlpha } from './terrain-material-atlas';

export const CHUNK_FLAG_HAS_TILES = 1, CHUNK_FLAG_FG_DEFINED = 8, CHUNK_FLAG_FILL = 16;
const EDGE_EXCEPTION = 2, NO_NOISE = 4;

/** The chunk RGBA8UI texture holds the biome color and flags. Foreground
 * holds the fill color and real alpha, including translucent water. Resolve
 * each run once within this call so setting changes apply to the next map. */
export function buildChunkTextures(map: object, width: number) {
  const { pixels } = map as { pixels: ArrayLike<number> };
  const height = BIOME_MAP_HEIGHT, count = width * height;
  const chunk = new Uint8Array(count * 4), fg = new Uint8Array(count * 4);
  const chunkWords = new Uint32Array(chunk.buffer), foreground = new Uint32Array(fg.buffer);
  let previous = -1;
  for (let i = 0; i < count; i++) {
    const color = pixels[i] & 0xffffff;
    if (color === previous) {
      chunkWords[i] = chunkWords[i - 1];
      foreground[i] = foreground[i - 1];
      continue;
    }
    previous = color;
    const name = BIOME_COLOR_TO_NAME[color];
    const fill = terrainFillColor(color) ?? TILE_FOREGROUND_COLORS[color];
    let flags = BIOME_COLORS_WITH_TILES.has(color) ? CHUNK_FLAG_HAS_TILES : 0;
    if (name && edgeNoiseOverlayExceptions.has(name)) flags |= EDGE_EXCEPTION;
    if (biomeEdgeNoiseFlag(color, 'noise_biome_edges') === 0) flags |= NO_NOISE;
    const o = i * 4;
    if (fill !== undefined) {
      flags |= CHUNK_FLAG_FG_DEFINED;
      if (FILL_LAYER_COLORS.has(color)) flags |= CHUNK_FLAG_FILL;
      fg[o] = fill >>> 16;
      fg[o + 1] = fill >>> 8;
      fg[o + 2] = fill;
      fg[o + 3] = flags & CHUNK_FLAG_FILL ? materialAlpha(FILL_LAYER_MATERIALS[color]) : 255;
    }
    chunk[o] = color >>> 16;
    chunk[o + 1] = color >>> 8;
    chunk[o + 2] = color;
    chunk[o + 3] = flags;
  }
  return { width, height, chunk, fg };
}

/** Heaven and hell repeat the first and last biome rows. The chunk,
 * foreground and fill tables depend only on color, so copy their resolved
 * rows. Coverage and region claims still need evaluation for every cell. */
export function repeatChunkRow(data: Uint8Array, row: number): Uint8Array;
export function repeatChunkRow(data: Uint32Array, row: number): Uint32Array;
export function repeatChunkRow(data: Uint8Array | Uint32Array, row: number): Uint8Array | Uint32Array {
  const stride = data.length / BIOME_MAP_HEIGHT;
  const source = data.subarray(row * stride, (row + 1) * stride);
  const plane = data instanceof Uint32Array ? new Uint32Array(data.length) : new Uint8Array(data.length);
  for (let y = 0; y < BIOME_MAP_HEIGHT; y++) plane.set(source, y * stride);
  return plane;
}

export function buildNoiseTable512() {
  const data = new Uint8Array(512 * 3);
  for (let i = 0; i < 512; i++) {
    data[i] = EDGE_NOISE[i & 255];
    data[512 + i] = PERM_CLASSIC[i & 255];
    data[1024 + i] = PERM_CUSTOM[i & 255];
  }
  return { width: 512, height: 3, data };
}
