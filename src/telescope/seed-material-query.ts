import { edgeLatticeWindow, createEdgeMaterialReader } from './native-edge-patch';
import { edgeSamples } from './edge-samples';
import { createWorldMaterialSampler, type SampledLattice } from './world-material-sampler';
import { prepareWorldKernel, worldKernelModule, type WorldKernel } from './world-kernel';
import { OPENING_MATERIAL_BLOCKS, type LiquidMaterialRect } from './liquid-material-query';
import { WORLD_HEIGHT, WORLD_TOP, type VerticalPlane } from './terrain-metadata';
import { PLANE_STRIDE } from '../worldgen/biome-layout';
import { PLANT_ROW_SHIFT } from './plant-table';
import { ELEVATOR_AIR_FLAG } from './terrain-elevator';
import { WATER_SHORE_FLAG, SHORE_DONOR_FLAG } from './water-shore';
import { resolveCellFull } from 'noita-telescope-full-pixels/engine_resolve/chunk_wobble.js';
import { engineBiomeForColor } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { yieldGenerationTask } from './generation-task';

export interface MaterialSource {
  seed: number;
  worldSize: number;
  biomeData: { pixels: Uint32Array };
  grid: SampledLattice;
  planes: ReadonlyMap<VerticalPlane, { chunks: Uint16Array }>;
  table: { width: number; data: Float32Array; liquidRow: number };
}

const hasNoise = (color: number) => engineBiomeForColor(color)?.noiseBiomeEdges !== false;
const readers = new WeakMap<MaterialSource, ReturnType<typeof prepare>>();

// The compact renderer does not require canvas readback. Resolve only the
// visible seed blocks from the original Wang samples, as scene edges do.
async function prepare(source: MaterialSource) {
  const { seed, worldSize, biomeData, grid } = source;
  await prepareWorldKernel();
  // Sampling yields to navigation. No other native job may overwrite the
  // current lattice window, so share compiled code but not linear memory.
  const wasm = worldKernelModule();
  const kernel = wasm ? new WebAssembly.Instance(wasm).exports as WorldKernel : undefined;
  const field = { seed, worldSize, biomeData };
  const at = createWorldMaterialSampler({ ...field, tileLayers: [] }, grid, true);
  return { field, kernel, at };
}

export async function querySeedCells(source: MaterialSource, rects: readonly LiquidMaterialRect[], current: () => void) {
  if (!rects.length || rects.length > OPENING_MATERIAL_BLOCKS || rects.some(({ x0, y0, w, h }) => w !== 256 || h !== 256 ||
      !Number.isSafeInteger(x0) || !Number.isSafeInteger(y0) || x0 % 256 || y0 % 256 ||
      Math.abs(x0) > 0x3fffffff || y0 < WORLD_TOP - WORLD_HEIGHT || y0 >= WORLD_TOP + 2 * WORLD_HEIGHT))
    throw new RangeError('Expected aligned material blocks');
  let ready = readers.get(source);
  if (!ready) readers.set(source, ready = prepare(source));
  const { field, kernel, at } = await ready;
  const { grid, worldSize } = source;
  const read = createEdgeMaterialReader(at), tiles = [];
  for (const rect of rects) {
    await yieldGenerationTask();
    current();
    const { x0, y0, w, h } = rect;
    const win = edgeLatticeWindow(grid, worldSize, x0, y0, w, h);
    const samples = new Int16Array(w * h);
    const batch = edgeSamples(win, field, grid.chunkCovered, at, kernel);
    await read(samples, x0, y0, w, h, () => { current(); return true; }, batch);
    current();
    tiles.push(encodeBlock(source, rect, samples, at));
  }
  return tiles;
}

// A 256px aligned block has one physical chunk header. Match the display
// shader's first applicable pool, checking its donor against the original
// samples, then apply plants. The existing scene mask owns the final cutouts.
function encodeBlock(source: MaterialSource, { x0, y0, w, h }: LiquidMaterialRect,
  samples: Int16Array, at: (x: number, y: number) => number) {
  const { worldSize, biomeData, table } = source;
  const pitch = worldSize * 512, center = pitch / 2;
  const pw = Math.floor((x0 + center) / pitch), plane = Math.floor((y0 - WORLD_TOP) / WORLD_HEIGHT);
  const dx = pw * pitch, dy = plane * WORLD_HEIGHT, surfaceOffset = plane * PLANE_STRIDE;
  const col = Math.floor((x0 - dx + center) / 512);
  const chunk = Math.floor((y0 - dy - WORLD_TOP) / 512) * worldSize + col;
  const { data, width, liquidRow } = table, start = liquidRow * width * 4;
  const header = start + 4 * chunk, flags = data[header + 2], owned = 1 << (plane + 1);
  const reach = (flags & 255) >> 3, plant = flags >> PLANT_ROW_SHIFT;
  const bytes = new Uint8Array(w * h * 4);
  const chunks = source.planes.get(plane as VerticalPlane)?.chunks;
  if (!chunks || !(flags & owned)) return bytes;
  const elevator = plane === 1 && (chunks[chunk] & ELEVATOR_AIR_FLAG);
  const shore = chunks[chunk] & WATER_SHORE_FLAG;
  const map = { w: worldSize, colorAt: (x: number, y: number) => biomeData.pixels[y * worldSize + x] & 0xffffff };
  const cell = { cx: 0, cy: 0 };
  for (let y = y0; y < y0 + h; y++) {
    const inBand = data[header + 3] & (1 << ((y & 511) >> 5));
    for (let x = x0; x < x0 + w; x++) {
      let mat = samples[(y - y0) * w + x - x0];
      if (shore) resolveCellFull(map, x, y, hasNoise, cell);
      if (elevator || (shore && !(chunks[cell.cy * worldSize + cell.cx] & SHORE_DONOR_FLAG))) {
        mat = 0;
      } else {
        if (inBand) for (let k = 0; k < data[header + 1]; k++) {
          const p = start + 4 * (data[header] + k * 2);
          if (x < data[p] + dx || x >= data[p + 1] + dx) continue;
          const level = data[p + 2] + surfaceOffset, liquid = data[p + 3], original = data[p + 4] + surfaceOffset;
          const bottom = Math.max(level, original) + reach;
          if (y < Math.min(level, original) - reach || y >= bottom) continue;
          if (mat === liquid && y < level) mat = 0;
          else if (!mat && y >= level && bottom < WORLD_TOP + dy + WORLD_HEIGHT) {
            const donor = Math.floor((bottom - dy - WORLD_TOP) / 512) * worldSize + col;
            if (data[start + 4 * donor + 2] & owned) {
              const below = bottom < y0 + h ? samples[(bottom - y0) * w + x - x0] : at(x, bottom);
              if (below === liquid) mat = liquid;
            }
          }
          break;
        }
        if (!mat && plant && plane === 0 && Math.abs(pw) <= 2) {
          const i = 4 * (plant * width + (x & 511));
          if (((data[i + Math.abs(pw)] >> (pw > 0 ? 10 : 0)) & 1023) === (y & 511) + 1) mat = data[i + 3];
        }
      }
      const i = 4 * ((y0 + h - 1 - y) * w + x - x0);
      bytes[i] = (mat + 1) & 255;
      bytes[i + 1] = (mat + 1) >> 8;
      bytes[i + 3] = 255;
    }
  }
  return bytes;
}
