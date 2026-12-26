/*!
 * Adapted from noita-telescope-vm/js/gl/material_atlas.js.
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

import { FILL_LAYER_MATERIALS } from 'noita-telescope-full-pixels/generator_config.js';
import { MATERIAL_COLOR_LOOKUP, MATERIAL_DATA } from 'noita-telescope-full-pixels/potion_config.js';
import textures from 'virtual:noitamap-packed-textures';
import { fetchWorldAsset } from '../worldgen/terrain-assets';
import { BIOME_MAP_HEIGHT } from './terrain-metadata';
import { FIRST_COLOR_INDEX, PALETTE_SIZE, type PaletteColors } from './terrain-palette';

type Layout = { width: number; height: number; textures: Record<string, number[]> };
export type MaterialAtlas = {
  width: number; height: number; data: Uint8Array; meta: Uint16Array;
  entryCount: number; entryByMaterial: Map<string, number>;
};

const xmlAlpha = new Map<string, number>();
for (const m of MATERIAL_DATA) {
  if (m.color) xmlAlpha.set(m.name, parseInt(m.color, 16) >>> 24);
}
export const materialAlpha = (name: string) => xmlAlpha.get(name) ?? 255;
export const materialAtlasEntry = (atlas: MaterialAtlas | null, name: string) =>
  (name && atlas?.entryByMaterial.get(name)) || 0;

let atlas: MaterialAtlas | null = null;
let loading: Promise<MaterialAtlas> | undefined;
const means = new WeakMap<MaterialAtlas, number[]>();

/** The texture stores one-based unsigned bytes, with 0 reserved for a flat
 * material. Rectangles are uploaded as four unsigned 16-bit components. */
export function decodeMaterialAtlas(layout: Layout, data: Uint8Array): MaterialAtlas {
  const { width, height, textures } = layout;
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 65535) ||
      data.length !== width * height * 4) throw Error('Invalid material atlas dimensions');
  if (!textures || typeof textures !== 'object' || Array.isArray(textures))
    throw Error('Invalid material atlas entries');
  const files = Object.keys(textures).sort();
  if (!files.length || files.length > 255) throw Error('Invalid material atlas entry count');
  const meta = new Uint16Array(files.length * 4), byFile = new Map<string, number>();
  for (const [i, file] of files.entries()) {
    const rect = textures[file];
    if (!Array.isArray(rect) || rect.length !== 4 || !rect.every(Number.isInteger))
      throw Error('Invalid material atlas rectangle');
    const [x, y, w, h] = rect;
    if (x < 0 || y < 0 || w < 1 || h < 1 || x + w > width || y + h > height)
      throw Error('Material atlas rectangle out of bounds');
    byFile.set(file, i + 1);
    meta.set(rect, i * 4);
  }
  const entryByMaterial = new Map<string, number>();
  for (const m of MATERIAL_DATA) {
    const entry = m.texture && byFile.get(m.texture);
    if (entry) entryByMaterial.set(m.name, entry);
  }
  return { width, height, data, meta, entryCount: files.length, entryByMaterial };
}

async function loadAtlas() {
  const [layout, pixels] = await Promise.all([
    fetchWorldAsset('../data/material_atlas.json'), fetchWorldAsset('../data/material_atlas.bin'),
  ]);
  if (!layout.ok || !pixels.ok) throw Error('Material atlas fetch failed');
  const [metadata, data] = await Promise.all([layout.json(), pixels.arrayBuffer()]);
  const result = decodeMaterialAtlas(metadata, new Uint8Array(data));
  // These means come from the same immutable inputs as the packed bytes.
  const baked = textures['material_atlas.bin']?.means;
  if (baked?.length === result.entryCount) means.set(result, baked);
  return atlas = result;
}

export function initMaterialAtlas() {
  return loading ??= loadAtlas().catch(error => {
    loading = undefined;
    throw error;
  });
}

export const getMaterialAtlas = () => atlas;

function wrap(value: number, size: number) {
  const remainder = value % size;
  return remainder < 0 ? remainder + size : remainder;
}

/** Exact unsigned AARRGGBB at global integer coordinates. A transparent
 * texel means no cell and must remain distinguishable from opaque white. */
export function materialTexelRGBA(atlas: MaterialAtlas, entry: number, x: number, y: number) {
  const { meta, width, data } = atlas, i = (entry - 1) * 4;
  const col = meta[i] + wrap(x, meta[i + 2]), row = meta[i + 1] + wrap(y, meta[i + 3]);
  const o = (row * width + col) * 4, alpha = data[o + 3];
  return alpha ? (alpha << 24 | data[o] << 16 | data[o + 1] << 8 | data[o + 2]) >>> 0 : -1;
}

/** Dev builds and fixtures do not carry precomputed averages. Collect
 * weighted RGB and ordinary alpha together on the first visit per entry. */
export function atlasEntryMean(atlas: MaterialAtlas, entry: number) {
  let words = means.get(atlas);
  if (!words) means.set(atlas, words = []);
  const cached = words[entry - 1];
  if (cached !== undefined) return cached;
  const { meta, width, data } = atlas, i = (entry - 1) * 4;
  const x = meta[i], y = meta[i + 1], w = meta[i + 2], h = meta[i + 3];
  let r = 0, g = 0, b = 0, sum = 0;
  for (let row = y; row < y + h; row++) {
    let o = (row * width + x) * 4;
    for (let col = 0; col < w; col++, o += 4) {
      const a = data[o + 3];
      r += data[o] * a; g += data[o + 1] * a; b += data[o + 2] * a; sum += a;
    }
  }
  return words[entry - 1] = sum ? (Math.round(sum / (w * h)) << 24 |
    Math.round(r / sum) << 16 | Math.round(g / sum) << 8 | Math.round(b / sum)) >>> 0 : 0;
}

export const atlasEntryMeanRGB = (atlas: MaterialAtlas, entry: number) => atlasEntryMean(atlas, entry) & 0xffffff;
export const atlasEntryMeanAlpha = (atlas: MaterialAtlas, entry: number) => atlasEntryMean(atlas, entry) >>> 24;
export function materialFlatAlpha(atlas: MaterialAtlas, name: string) {
  const entry = materialAtlasEntry(atlas, name);
  return entry ? atlasEntryMeanAlpha(atlas, entry) : materialAlpha(name);
}

/** Two rows of bytes. The first selects texture entries and the second
 * carries compositing alpha when texel detail is disabled. */
export function buildPaletteMaterialTable(atlas: MaterialAtlas, { colors, size }: PaletteColors) {
  const table = new Uint8Array(PALETTE_SIZE * 2);
  table.fill(255, PALETTE_SIZE);
  for (let i = FIRST_COLOR_INDEX; i < size; i++) {
    const name = MATERIAL_COLOR_LOOKUP[(colors[i] & 0xffffff).toString(16).padStart(6, '0')];
    if (!name) continue;
    const entry = table[i] = materialAtlasEntry(atlas, name);
    table[PALETTE_SIZE + i] = entry ? atlasEntryMeanAlpha(atlas, entry) : materialAlpha(name);
  }
  return table;
}

export function buildFillMaterialTable(atlas: MaterialAtlas, map: object, width: number) {
  const { pixels } = map as { pixels: ArrayLike<number> };
  const table = new Uint8Array(width * BIOME_MAP_HEIGHT);
  let previous = -1, entry = 0;
  for (let i = 0; i < table.length; i++) {
    const color = pixels[i] & 0xffffff;
    if (color !== previous) {
      entry = materialAtlasEntry(atlas, FILL_LAYER_MATERIALS[color]);
      previous = color;
    }
    table[i] = entry;
  }
  return table;
}
