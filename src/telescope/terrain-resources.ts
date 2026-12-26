/*!
 * Adapted from noita-telescope-vm/js/gl/terrain_resources.js and indirection.js.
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

import { buildTerrainAtlas, type AtlasLayer } from './terrain-atlas';
import { BIOME_MAP_HEIGHT, WORLD_TOP } from './terrain-metadata';
import type { CachedTileLayer } from './tile-layer-cache';
import { CHUNK_SIZE } from '../constants';
import { getWorldCenter, getWorldSize } from '../worldgen/biome-layout';
import { BIOME_COLOR_TO_NAME, BIOME_COLORS_WITH_TILES, GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { edgeNoiseOverlayExceptions, transparentBackgroundExceptions } from 'noita-telescope-full-pixels/image_processing.js';
import { buildPaletteLUT, type PaletteOptions } from './terrain-palette';

// Visual Wang tiles extend five cells beyond the authored layer origin.
const VISUAL_TILE_OFFSET_X = -5, VISUAL_TILE_OFFSET_Y = -5;
export { BIOME_MAP_HEIGHT };
export const NO_REGION = 0xffff;
type Layer = AtlasLayer & Omit<CachedTileLayer, 'buffer' | 'validChunks' | 'height'> & { validChunks?: Iterable<string> };
type MapPixels = { pixels: ArrayLike<number> };
type World = { isNGP?: boolean; gameMode?: string };
type Options = World & { maxTextureSize?: number; atlasWidth?: number; lut?: PaletteOptions };

function regionTable(layers: readonly Layer[], rects: ({ x: number; y: number } | null)[], opts: World) {
  const center = CHUNK_SIZE * getWorldCenter(opts.isNGP ?? false, opts.gameMode ?? 'normal');
  const regions = [];
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i];
    if (!rect) continue;
    const layer = layers[i], name = layer.biomeName;
    let flags = layer.validChunks ? 0 : 1;
    if (edgeNoiseOverlayExceptions.has(name)) flags |= 2;
    if (transparentBackgroundExceptions.has(name)) flags |= 4;
    regions.push({
      slot: regions.length, layerIndex: i, biomeName: name,
      biomeColor: (GENERATOR_CONFIG[name]?.color ?? 0) & 0xffffff,
      atlasX: rect.x, atlasY: rect.y, width: layer.width, mapH: layer.mapH,
      worldOriginX: layer.correctedX - center + VISUAL_TILE_OFFSET_X,
      worldOriginY: layer.correctedY + WORLD_TOP + VISUAL_TILE_OFFSET_Y,
      flags,
    });
  }
  return regions;
}

/** A claim only matters if it matches the selected plane's biome. Visit
 * layers in slot order to preserve first claim and per-cell conflict counts
 * without constructing arrays of candidate pairs for all three planes. */
export function buildChunkIndirection(map: MapPixels, layers: readonly Layer[],
  regions: ReturnType<typeof regionTable>, opts: World = {}) {
  const width: number = getWorldSize(opts.isNGP ?? false, opts.gameMode ?? 'normal');
  const height = BIOME_MAP_HEIGHT, count = width * height;
  const slots = new Uint16Array(count).fill(NO_REGION);
  const flags = new Uint8Array(count), duplicate = new Uint8Array(count);
  const names = new Array<string | undefined>(count);
  for (let i = 0; i < count; i++) {
    const color = (map.pixels[i] ?? 0) & 0xffffff;
    const name = BIOME_COLOR_TO_NAME[color];
    names[i] = name;
    if (BIOME_COLORS_WITH_TILES.has(color)) flags[i] |= 1;
    if (name && edgeNoiseOverlayExceptions.has(name)) flags[i] |= 2;
  }
  let covered = 0, conflicts = 0;
  function claim(cell: number, region: typeof regions[number]) {
    if (!names[cell] || names[cell] !== region.biomeName) return;
    if (slots[cell] === NO_REGION) {
      slots[cell] = region.slot;
      covered++;
    } else if (!duplicate[cell]) {
      duplicate[cell] = 1;
      conflicts++;
    }
  }
  for (const region of regions) {
    const layer = layers[region.layerIndex];
    if (layer.validChunks) {
      for (const key of layer.validChunks) {
        const comma = key.indexOf(',');
        const x = parseInt(key.substring(0, comma), 10), y = parseInt(key.substring(comma + 1), 10);
        if (x >= 0 && y >= 0 && x < width && y < height) claim(y * width + x, region);
      }
    } else {
      const x0 = layer.chunkBasePos?.x ?? layer.minX, y0 = layer.chunkBasePos?.y ?? layer.minY;
      const right = Math.min(width, x0 + Math.max(1, Math.ceil(layer.w / CHUNK_SIZE)));
      const bottom = Math.min(height, y0 + Math.max(1, Math.ceil(layer.h / CHUNK_SIZE)));
      for (let y = Math.max(0, y0); y < bottom; ++y)
        for (let x = Math.max(0, x0); x < right; ++x) claim(y * width + x, region);
    }
  }
  return { width, height, slots, flags, covered, conflicts };
}

export function buildTerrainResources(input: readonly unknown[], biomeData: object, opts: Options = {}) {
  if (!('pixels' in biomeData) || !biomeData.pixels) throw Error('Terrain biome map unavailable');
  const layers = input as readonly Layer[];
  const { palette, atlas } = buildTerrainAtlas(layers, opts.maxTextureSize ?? 4096, opts.atlasWidth);
  const paletteLUT = buildPaletteLUT(palette, opts.lut);
  const regions = regionTable(layers, atlas.rects, opts);
  const indirection = buildChunkIndirection(biomeData as MapPixels, layers, regions, opts);
  const stats = {
    layers: layers.length, regions: regions.length, paletteSize: palette.size,
    collapsedGrayLevels: palette.grayLevels.length, atlasWidth: atlas.width, atlasHeight: atlas.height,
    atlasBytes: atlas.data.byteLength, occupancy: atlas.occupancy, coveredChunks: indirection.covered,
    chunkConflicts: indirection.conflicts, unknownColors: atlas.unknownColors,
  };
  return { palette, paletteLUT, atlas, regions, indirection, stats };
}
