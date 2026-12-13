import { worldKernel } from './world-kernel';

type Layer = {
  biomeName: string;
  width: number;
  mapH: number;
  minX: number;
  minY: number;
  buffer?: Uint8Array;
  mineContacts?: Uint8Array;
};
type Markers = Record<string, readonly { color: number }[]>;
type Position = (chunkX: number, chunkY: number, x: number, y: number, pw: number, vertical: number,
  ngPlus: boolean, gameMode: string) => { x: number; y: number };
type Scan = (width: number, height: number, x: number, y: number, biome: number,
  colors: number, hasContacts: number) => number;
let firstScan = true;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

/** Scan the final claimed pixels into the worker's four-word rows directly.
 * Compute the initial coordinate with the active fork's grid phase. Each
 * subsequent tile advances by 10 in its local axis. The parallel-world
 * shift and seam checks remain in the per-world projection pass. */
export function tryWangScan(layers: readonly Layer[], ngPlus: boolean, mode: string,
  markers: Markers, position: Position) {
  const engine = worldKernel();
  if (!engine?.wang_scan || !littleEndian) return;
  const scan = engine.wang_scan as Scan;
  const biomes: string[] = [];
  const parts: Int32Array[] = [];
  let length = 0;
  try {
    for (const layer of layers) {
      const { biomeName, width, mapH, buffer, mineContacts } = layer;
      const table = markers[biomeName];
      if (!buffer || !table?.length) continue;
      const cells = width * mapH;
      if (typeof biomeName !== 'string' || table.length > 255 || !Number.isInteger(width) || !Number.isInteger(mapH) ||
          width < 1 || width > 3584 || mapH < 1 || mapH > 2458 ||
          !(buffer instanceof Uint8Array) || buffer.length < (cells + 4 * width) * 3 ||
          (mineContacts && (!(mineContacts instanceof Uint8Array) || mineContacts.length < cells + 4 * width))) return;
      const { x, y } = position(layer.minX, layer.minY, 0, 0, 0, 0, ngPlus, mode);
      if (!Object.is(x, x | 0) || !Object.is(y, y | 0)) return;
      const start = engine.input_ptr(table.length * 4 + cells * (mineContacts ? 4 : 3));
      if (!start || start % 4) return;
      const memory = engine.memory.buffer;
      const colors = new Uint32Array(memory, start, table.length);
      for (let i = 0; i < table.length; i++) {
        const color = table[i].color;
        colors[i] = Number.isInteger(color) && color > 0 && color < 0xffffff ? color : 0;
      }
      const rgb = start + colors.byteLength;
      // All Wang buffers include four padding rows outside the spawn field.
      new Uint8Array(memory, rgb, 3 * cells).set(buffer.subarray(12 * width, 12 * width + 3 * cells));
      if (mineContacts) new Uint8Array(memory, rgb + 3 * cells, cells)
        .set(mineContacts.subarray(4 * width, 4 * width + cells));
      const prior = biomes.indexOf(biomeName);
      if (!scan(width, mapH, x, y, prior < 0 ? biomes.length : prior, table.length, mineContacts ? 1 : 0)) return;
      const bytes = engine.output_len();
      if (!bytes) continue;
      if (bytes % 16 || bytes > 16 * cells) return;
      if (prior < 0) biomes.push(biomeName);
      const part = new Int32Array(engine.memory.buffer, engine.output_ptr(), bytes / 4).slice();
      parts.push(part);
      length += part.length;
    }
    const rows = new Int32Array(length);
    let at = 0;
    for (const part of parts) { rows.set(part, at); at += part.length; }
    if (firstScan && rows.length) {
      firstScan = false;
      performance.mark?.('noitamap.worldgen.spawns');
    }
    return { biomes, rows };
  } catch (error) {
    console.warn('[Telescope] Spawn scan unavailable, continuing in JavaScript', error);
  }
}
