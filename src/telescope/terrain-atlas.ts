import { shelfPack } from 'noita-telescope-full-pixels/gl/atlas.js';
import { buildPaletteFromColors } from 'noita-telescope-full-pixels/gl/palette.js';
import { worldKernel } from './world-kernel';

type Layer = { width: number; mapH: number; buffer?: Uint8Array };
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const HEADER = 2048;

/** Keep the original shelf order and palette builder. Only the RGB census
 * and R8 conversion move into the worker's Wasm instance. Each upload is a
 * single layer, so a whole world's worth of input never has to be copied. */
export function terrainAtlas(layers: Layer[], width: number, kernel = worldKernel()) {
  if (!kernel || !littleEndian || !Number.isInteger(width) || width < 1 || width > 16384) return;
  try {
    const items = layers.map(l => l.buffer ? { w: l.width, h: l.mapH } : { w: 0, h: 0 });
    for (const { w, h } of items)
      if (!Number.isInteger(w) || !Number.isInteger(h) || w < 0 || h < 0 || h > 16384) return;
    const pack = shelfPack(items, width);
    if (!pack || !pack.height || pack.height > 16384 || !kernel.atlas_begin(width, pack.height)) return;
    const rects = layers.map((layer, i) => layer.buffer ? pack.rects[i] : null);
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
    const palette = buildPaletteFromColors(new Uint32Array(memory, ptr + 4, count));
    const data = new Uint8Array(memory, ptr + HEADER, size).slice();
    const atlas = { data, width, height: pack.height, rects, usedArea: pack.usedArea,
      occupancy: pack.occupancy, unknownColors: 0 };
    return { palette, atlas };
  } catch {
    // The fallback can still use all original layer bytes and settings.
    return;
  }
}
