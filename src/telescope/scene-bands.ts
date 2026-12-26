import { PERM_CLASSIC, PERM_CUSTOM } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { engineBiomeForColor } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { worldKernel } from './world-kernel';

const littleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

type Band = {
  mat: number; min: number; max: number; limY?: number[] | null; addP?: number[] | null;
  rare?: { perlin: boolean; polka: boolean; boxed: boolean; sx: number; sy: number;
    ox: number; oy: number; plo: number; phi: number; prob: number; rmin: number; rmax: number } | null;
};

/** The native material, wall and scene kernels share this record layout. */
export function appendBand(fields: number[], { mat, min, max, addP, rare: r }: Band) {
  if (!Number.isInteger(mat) || mat < 1 || mat > 65535) return false;
  const flags = (addP ? 1 : 0) | (r?.perlin ? 2 : 0) | (r?.polka ? 4 : 0) | (r?.boxed ? 8 : 0);
  fields.push(mat, min, max, flags, addP?.[0] ?? 0, addP?.[1] ?? 0,
    r?.sx ?? 0, r?.sy ?? 0, r?.ox ?? 0, r?.oy ?? 0, r?.plo ?? 0, r?.phi ?? 0,
    r?.prob ?? 0, r?.rmin ?? 0, r?.rmax ?? 0);
  return true;
}

/** Keep VM coefficients as doubles. Some are rounded only after multiplying
 * by the absolute pixel coordinate. Reject unhandled band rules as a unit. */
export function bandTable(name: string, y: number, height: number) {
  if (!['the_sky', 'the_end', 'crypt', 'pyramid', 'wizardcave'].includes(name)) return;
  const biome = engineBiomeForColor(GENERATOR_CONFIG[name].color);
  if (!biome?.supported || biome.topo !== 2 || !biome.bands.length || biome.bands.length > 8) return;
  const fields = [biome.setMin, biome.setMax];
  let first = -Infinity, last = Infinity;
  for (const band of biome.bands) {
    const { limY } = band;
    if (limY) {
      if (y > limY[1]) { first = Math.max(first, Math.floor(limY[1]) + 1); continue; }
      if (y + height - 1 < limY[0]) { last = Math.min(last, Math.ceil(limY[0]) - height); continue; }
      if (y < limY[0] || y + height - 1 > limY[1]) return;
      first = Math.max(first, limY[0]);
      last = Math.min(last, limY[1] - height + 1);
    }
    if (!appendBand(fields, band)) return;
  }
  if (!fields.every(Number.isFinite)) return;
  return { bytes: new Uint8Array(Float64Array.from(fields).buffer), count: (fields.length - 2) / 15, first, last };
}

/** Only code 1 means full biome fill. Zero elsewhere lets the caller keep
 * untouched pixels and explicit materials independent of the chooser.
 * Missing, obsolete or rejected kernels use the original scalar painter. */
export function sceneBands(biome: string, x: number, y: number, width: number, height: number,
  cells: Uint8Array, engine = worldKernel(), grid?: import('./room-materials').RoomGrid): Uint16Array | undefined {
  if (!littleEndian || typeof engine?.scene_bands !== 'function' ||
      !Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > 500000 || Math.abs(y) > 500000 ||
      !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      width > 1024 || height > 1024 || !(cells instanceof Uint8Array) || cells.length !== width * height) return;
  try {
    const table = bandTable(biome, y, height);
    if (!table) return;
    const end = 512 + table.bytes.length + cells.length;
    const length = end + (grid?.mat.byteLength ?? 0);
    const ptr = engine.input_ptr(length);
    if (!ptr) return;
    const input = new Uint8Array(engine.memory.buffer, ptr, length);
    input.set(PERM_CLASSIC);
    input.set(PERM_CUSTOM, 256);
    input.set(table.bytes, 512);
    input.set(cells, 512 + table.bytes.length);
    if (grid) input.set(new Uint8Array(grid.mat.buffer, grid.mat.byteOffset, grid.mat.byteLength), end);
    if (!engine.scene_bands(x, y, width, height, table.count,
      grid?.center ?? 0, grid?.left ?? 0, grid?.top ?? 0, grid?.cols ?? 0)) return;
    const out = engine.output_ptr();
    // The worker kernel pads the shared output buffer to four bytes.
    if (!out || out % 2 || engine.output_len() !== ((cells.length + 1) & ~1) * 2) return;
    return new Uint16Array(engine.memory.buffer, out, cells.length).slice();
  } catch { return; }
}
