/*!
 * Adapted from noita-telescope-vm/js/gl/atlas.js and palette.js.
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

import { buildPaletteFromColors } from './terrain-palette';
import { worldKernel } from './world-kernel';

export type AtlasLayer = { width: number; mapH: number; buffer?: Uint8Array | null };
type Palette = ReturnType<typeof buildPaletteFromColors>;
type Rect = { x: number; y: number; w: number; h: number };
type Layout = { width: number; height: number; rects: (Rect | null)[]; usedArea: number; occupancy: number };
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const HEADER = 2048;

/** Sort the shelves once. The selected rectangles can be consumed directly
 * by either path, even when a small texture limit rules out a narrow atlas. */
function layout(layers: readonly AtlasLayer[], limit: number, preferred?: number): Layout | undefined {
  const items = [];
  let usedArea = 0;
  for (let i = 0; i < layers.length; i++) {
    const { width: w, mapH: h, buffer } = layers[i];
    if (!buffer) continue;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 0 || h < 0 || w > limit || h > limit ||
        !(buffer instanceof Uint8Array) || buffer.length < (h + 4) * w * 3) return;
    items.push({ i, w, h });
    usedArea += w * h;
  }
  items.sort((a, b) => b.h - a.h || b.w - a.w || a.i - b.i);
  for (const width of preferred == null ? [2048, 4096, 8192, 16384] : [preferred]) {
    if (!Number.isInteger(width) || width <= 0 || width > limit || usedArea > width * limit) continue;
    let x = 0, y = 0, shelf = 0;
    const rects: (Rect | null)[] = Array(layers.length).fill(null);
    for (const { i, w, h } of items) {
      if (w > width) { y = limit + 1; break; }
      if (x + w > width) { y += shelf; x = 0; shelf = 0; }
      shelf = Math.max(shelf, h);
      rects[i] = { x, y, w, h };
      x += w;
    }
    const height = y + shelf;
    if (height <= limit) return { width, height, rects, usedArea, occupancy: height ? usedArea / (width * height) : 0 };
  }
}

function packed(layers: readonly AtlasLayer[], pack: Layout, kernel: ReturnType<typeof worldKernel>) {
  const { width, rects } = pack;
  if (!kernel || !littleEndian || !pack.height) return;
  try {
    if (!kernel.atlas_begin(width, pack.height)) return;
    for (let i = 0; i < layers.length; i++) {
      const rect = rects[i], { buffer, width: w, mapH } = layers[i];
      if (!rect || !buffer) continue;
      const start = 12 * w, bytes = 3 * w * mapH;
      if (!(buffer instanceof Uint8Array) || buffer.length < start + bytes) return;
      const input = kernel.input_ptr(bytes);
      if (!input) return;
      new Uint8Array(kernel.memory.buffer, input, bytes).set(buffer.subarray(start, start + bytes));
      if (!kernel.atlas_layer(rect.x, rect.y, w, mapH)) return;
    }
    if (!kernel.atlas_finish()) return;
    const ptr = kernel.output_ptr(), size = width * pack.height, memory = kernel.memory.buffer;
    if (!ptr || ptr % 4 || kernel.output_len() !== HEADER + Math.ceil(size / 4) * 4) return;
    const count = new Uint32Array(memory, ptr, 1)[0];
    if ((count + 1) * 4 > HEADER) return;
    const palette: Palette = buildPaletteFromColors(new Uint32Array(memory, ptr + 4, count));
    const data = new Uint8Array(memory, ptr + HEADER, size).slice();
    const atlas = { data, width, height: pack.height, rects, usedArea: pack.usedArea,
      occupancy: pack.occupancy, unknownColors: 0 };
    return { palette, atlas };
  } catch {
    // The fallback can still use all original layer bytes and settings.
    return;
  }
}

/** Fallback for environments without the Wasm kernel. Store temporary
 * palette IDs directly in the destination. This avoids a second RGB scan
 * and two 16 MiB scratch tables for the color census and index conversion. */
function fallback(layers: readonly AtlasLayer[], pack: Layout) {
  const data = new Uint8Array(pack.width * pack.height);
  const slots = new Uint32Array(4096), colors: number[] = [];
  let next = 3;
  // Slot words use the low 24 bits for RGB and the high byte for a
  // temporary index. Preseed white. Zero is both a free slot and air.
  slots[Math.imul(0xffffff, 0x9e3779b1) >>> 20] = 0x02ffffff;
  for (let i = 0; i < layers.length; i++) {
    const rect = pack.rects[i], bytes = layers[i].buffer;
    if (!rect || !bytes) continue;
    let src = 12 * rect.w;
    for (let y = 0; y < rect.h; y++) {
      let dst = (rect.y + y) * pack.width + rect.x;
      for (let x = 0; x < rect.w; x++, src += 3, dst++) {
        const rgb = bytes[src] << 16 | bytes[src + 1] << 8 | bytes[src + 2];
        if (!rgb) continue;
        let slot = Math.imul(rgb, 0x9e3779b1) >>> 20;
        if ((slots[slot] & 0xffffff) === rgb) {
          data[dst] = slots[slot] >>> 24;
          continue;
        }
        while (slots[slot] && (slots[slot] & 0xffffff) !== rgb) slot = (slot + 1) & 4095;
        if (!slots[slot]) {
          const token = ((rgb ^ (rgb >> 8)) & 0xffff) === 0 ? 1 : next++;
          if (token > 255) throw Error('GL palette overflow');
          slots[slot] = rgb | token << 24;
          colors.push(rgb);
        }
        data[dst] = slots[slot] >>> 24;
      }
    }
  }
  const palette: Palette = buildPaletteFromColors(colors);
  const remap = new Uint8Array(256);
  let wrapped = -1, unknownColors = 0;
  for (const entry of slots) {
    if (!entry) continue;
    const index = palette.index.get(entry & 0xffffff)!;
    // The reference's byte lookup stores index + 1. Its last entry wraps
    // to the unknown sentinel and renders as air.
    if (index === 255) wrapped = entry >>> 24;
    else remap[entry >>> 24] = index;
  }
  if (wrapped >= 0) {
    for (const token of data) if (token === wrapped) unknownColors++;
  }
  for (let i = 0; i < data.length; i++) data[i] = remap[data[i]];
  return { palette, atlas: { ...pack, data, unknownColors } };
}

export function terrainAtlas(layers: readonly AtlasLayer[], width: number, kernel = worldKernel()) {
  const plan = layout(layers, 16384, width);
  return plan && packed(layers, plan, kernel);
}

export function buildTerrainAtlas(layers: readonly AtlasLayer[], maxTextureSize: number, width?: number,
  kernel = worldKernel()) {
  const plan = layout(layers, Math.min(16384, maxTextureSize), width);
  if (!plan) throw Error('Terrain layer data or atlas size is invalid');
  return packed(layers, plan, kernel) ?? fallback(layers, plan);
}
