/*!
 * Adapted from noita-telescope-vm/js/gl/palette.js.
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

import { MATERIAL_COLOR_CONVERSION } from 'noita-telescope-full-pixels/potion_config.js';

export const PALETTE_SIZE = 256, FIRST_COLOR_INDEX = 3;
export const PALETTE_ALPHA_SKIP = 0, PALETTE_ALPHA_CHUNK_FG = 1;
export type PaletteColors = { colors: ArrayLike<number>; size: number };
export type PaletteOptions = {
  recolorMaterials?: boolean;
  clearSpawnPixels?: boolean;
  whiteMode?: 'gray' | 'air' | 'direct';
};

/** The atlas indexes distinct RGB values in numerical order. Reserve 0 for
 * air, 1 for all non-extreme grays (chunk foreground) and 2 for white. */
export function buildPaletteFromColors(colors: Iterable<number>) {
  const grayLevels: number[] = [], direct: number[] = [];
  for (const color of colors) {
    if (color === 0 || color === 0xffffff) continue;
    if (((color ^ (color >>> 8)) & 0xffff) === 0) grayLevels.push(color);
    else direct.push(color);
  }
  const size = FIRST_COLOR_INDEX + direct.length;
  if (size > PALETTE_SIZE) throw Error(`GL palette overflow: ${size} entries needed, ${PALETTE_SIZE} available`);
  grayLevels.sort((a, b) => a - b);
  direct.sort((a, b) => a - b);
  const table = new Uint32Array(PALETTE_SIZE);
  table[1] = 0x808080;
  table[2] = 0xffffff;
  table.set(direct, FIRST_COLOR_INDEX);
  const index = new Map([[0, 0], [0xffffff, 2]]);
  for (const color of grayLevels) index.set(color, 1);
  for (let i = 0; i < direct.length; i++) index.set(direct[i], FIRST_COLOR_INDEX + i);
  return { colors: table, size, index, grayLevels, indexOf: (color: number) => index.get(color) };
}

/** The fourth byte is a shader paint instruction. Real cell opacity is
 * stored separately in the material table. Index zero stays transparent. */
export function buildPaletteLUT({ colors, size }: PaletteColors, opts: PaletteOptions = {}) {
  const lut = new Uint8Array(PALETTE_SIZE * 4);
  const write = (index: number, color: number, mode: number) => {
    const offset = index * 4;
    lut[offset] = color >>> 16;
    lut[offset + 1] = color >>> 8;
    lut[offset + 2] = color;
    lut[offset + 3] = mode;
  };
  write(1, colors[1], PALETTE_ALPHA_CHUNK_FG);
  write(2, 0xffffff, opts.whiteMode === 'air' ? PALETTE_ALPHA_SKIP :
    opts.whiteMode === 'direct' ? 255 : PALETTE_ALPHA_CHUNK_FG);
  for (let i = FIRST_COLOR_INDEX; i < size; i++) {
    const raw = colors[i];
    const material = opts.recolorMaterials === false ? undefined : MATERIAL_COLOR_CONVERSION[raw];
    if (material !== undefined) write(i, material, 255);
    else write(i, raw, opts.clearSpawnPixels ? PALETTE_ALPHA_SKIP : 255);
  }
  return lut;
}
