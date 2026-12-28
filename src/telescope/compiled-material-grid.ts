import { materialRegion } from './material-region';
import { readMaterialGrid } from './material-grid';
import { worldKernel, type WorldKernel } from './world-kernel';
import type { WorldMaterialLattice } from './world-material-sampler';

type Layer = Parameters<typeof materialRegion>[0] & { biomeName: string; minX: number; minY: number };
export type MaterialTables = {
  claimedChunks(layer: Layer, width: number, height: number): [number, number][];
  COLOR_TO_ID: ReadonlyMap<number, number>;
  SPAWN_BY_BIOME: ReadonlyMap<number, ReadonlySet<number>>;
  ALL_SPAWN: ReadonlySet<number>;
};

/** The CPU planes are consecutive claimed spans in row order. A missing
 * sample has exactly zero coverage and material. The GPU still gets the
 * same complete, wrapped texture, including the unclaimed cells. */
export type TerrainSamples = WorldMaterialLattice & {
  sparse?: { ranges: Uint32Array; index(x: number, y: number): number };
};
const sample = (cell: number) => Math.trunc(cell * 512 / 10);
const chunk = (value: number) => Math.floor(((value + 1) * 10 - 1) / 512);

function planRows(covered: Uint8Array, width: number, height: number) {
  const offsets = new Int32Array(covered.length).fill(-1);
  const pitch = new Uint16Array(height);
  const ranges: number[] = [];
  const GW = sample(width);
  let count = 0;
  for (let cy = 0; cy < height; cy++) {
    const top = sample(cy), bottom = sample(cy + 1), first = ranges.length;
    for (let cx = 0; cx < width;) {
      if (!covered[cy * width + cx]) { cx++; continue; }
      const left = sample(cx);
      do {
        offsets[cy * width + cx] = count + pitch[cy] + sample(cx) - left;
        cx++;
      } while (cx < width && covered[cy * width + cx]);
      const span = sample(cx) - left;
      ranges.push(top * GW + left, span);
      pitch[cy] += span;
    }
    if (!pitch[cy]) continue;
    // Consecutive claims must remain one span when a pool crosses a chunk.
    const last = ranges.length;
    for (let y = 1; y < bottom - top; y++)
      for (let i = first; i < last; i += 2) ranges.push(ranges[i] + y * GW, ranges[i+1]);
    count += (bottom - top) * pitch[cy];
  }
  const index = (x: number, y: number) => {
    const cx = chunk(x), cy = chunk(y);
    const offset = offsets[cy * width + cx];
    return offset < 0 ? -1 : offset + (y - sample(cy)) * pitch[cy] + x - sample(cx);
  };
  return { count, pitch, index, ranges: Uint32Array.from(ranges) };
}

/** A synchronous borrower can copy just its required complete chunks
 * before the remaining regions are decoded. Never retain these Wasm views. */
type EarlyGridRead = { priority: Uint8Array; read(grid: TerrainSamples): void };

// Each record has its absolute start, length, stored material and coverage
// immediately above the surface. Consume once, before reusing the kernel.
function collectLiquidRuns(kernel: WorldKernel, ids: Set<number>) {
  if (!kernel.liquid_runs) return;
  try {
    const input = kernel.input_ptr(65536);
    if (!input) return;
    const liquid = new Uint8Array(kernel.memory.buffer, input, 65536).fill(0);
    for (const id of ids)
      if (Number.isInteger(id) && id >= -1 && id < 65535) liquid[id + 1] = 1;
    const count = kernel.liquid_runs() - 1;
    if (count < 0 || count > 65536 || kernel.output_len() !== count * 16) return;
    if (!count) return new Uint32Array();
    const offset = kernel.output_ptr();
    if (!offset || offset % 4) return;
    return new Uint32Array(kernel.memory.buffer, offset, count * 4).slice();
  } catch { return; }
}

/** Use only for freshly generated Regular layers. The compiler owns every
 * write, so unclaimed cells are zero by construction. Older or externally
 * supplied grids continue through the validating encoder. */
export function compileMaterialGrid(layers: Layer[], config: Record<string, { color?: number }>,
  width: number, height: number, tables: MaterialTables, kernel = worldKernel(), early?: EarlyGridRead,
  liquidIds?: Set<number>, lifetime: 'owned' | 'borrowed' = 'owned') {
  if (!kernel || !('claimedChunks' in tables) || width !== 70 || height !== 48) return;
  const GW = sample(width), GH = sample(height);
  const chunkCovered = new Uint8Array(width * height);
  try {
    const jobs = [];
    let overlap = false, pending = 0;
    for (const layer of layers) {
      if (!layer.buffer) continue;
      const ox = sample(layer.minX), oy = sample(layer.minY);
      if (!Number.isSafeInteger(ox) || !Number.isSafeInteger(oy)) return;
      const claims: { left: number; top: number; source: number; cols: number; rows: number; y: number }[] = [];
      let first = false;
      // A region can enumerate its own chunks in flood-fill order. Merge
      // touching rectangles in that region only, retaining layer priority.
      const chunks = tables.claimedChunks(layer, width, height).slice();
      chunks.sort(([ax, ay], [bx, by]) => ay - by || ax - bx);
      for (const [x, y] of chunks) {
        if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height) return;
        const left = Math.max(sample(x), ox), right = Math.min(sample(x+1), ox + layer.width);
        const top = Math.max(sample(y), oy), bottom = Math.min(sample(y+1), oy + layer.mapH);
        if (left >= right || top >= bottom) continue;
        const cell = y * width + x;
        if (chunkCovered[cell]) overlap = true;
        if (early?.priority[cell]) first = true;
        chunkCovered[cell] = 1;
        const last = claims[claims.length - 1];
        if (last && last.y === y && last.left + last.cols === left) {
          last.cols += right - left;
        } else {
          claims.push({ left, top, source: (top - oy) * layer.width + left - ox,
            cols: right - left, rows: bottom - top, y });
        }
      }
      if (claims.length) jobs.push({ layer, claims, first });
      if (first) pending++;
    }
    const { count, pitch, index, ranges } = planRows(chunkCovered, width, height);
    if (!count) return;
    const rows = ranges.length / 2;
    const input = kernel.material_grid_begin(rows, count);
    if (!input || input % 4) return;
    new Uint32Array(kernel.memory.buffer, input, ranges.length).set(ranges);
    // A region's neighbour vote is local to its original RGB buffer.
    // Only reorder when destination chunks are disjoint. Overlapping
    // claims keep their original order and wait for the complete grid.
    if (pending && !overlap) jobs.sort((a, b) => Number(b.first) - Number(a.first));
    for (const { layer, claims, first } of jobs) {
      const color = (config[layer.biomeName]?.color ?? 0) & 0xffffff;
      const spawn = tables.SPAWN_BY_BIOME.get(color) ?? tables.ALL_SPAWN;
      if (!materialRegion(layer, tables.COLOR_TO_ID, spawn, kernel)) return;
      for (const { left, top, source, cols, rows, y } of claims) {
        if (!kernel.material_grid_copy(layer.width, layer.mapH, source, index(left, top), pitch[y], cols, rows)) return;
      }
      if (first && early && !overlap && --pending === 0) {
        const memory = kernel.memory.buffer, offset = input + ranges.byteLength;
        early.read({ GW, GH, chunkCovered, sparse: { ranges, index },
          cov: new Float32Array(memory, offset, count),
          mat: new Uint16Array(memory, offset + count * 4, count) });
      }
    }
    const tokens = kernel.material_grid_finish(GW, GH);
    const upload = readMaterialGrid(kernel, input, rows, count, GW, GW * GH, tokens);
    if (!upload) return;
    const liquidRuns = liquidIds && collectLiquidRuns(kernel, liquidIds);
    // The serial terrain worker consumes these samples before the next
    // material_grid_begin. Its other Wasm calls can grow memory and detach
    // both views, but the grid's allocation and offsets stay fixed.
    const memory = kernel.memory, offset = input + ranges.byteLength;
    const shared = { GW, GH, chunkCovered, sparse: { ranges, index } };
    let lattice: TerrainSamples;
    if (lifetime === 'borrowed') {
      let cov = new Float32Array(memory.buffer, offset, count);
      let mat = new Uint16Array(memory.buffer, offset + count * 4, count);
      lattice = { ...shared,
        get cov() {
          if (!cov.length) cov = new Float32Array(memory.buffer, offset, count);
          return cov;
        },
        get mat() {
          if (!mat.length) mat = new Uint16Array(memory.buffer, offset + count * 4, count);
          return mat;
        },
      };
    } else {
      const planes = new Uint8Array(memory.buffer, offset, count * 6).slice();
      lattice = { ...shared, cov: new Float32Array(planes.buffer, 0, count),
        mat: new Uint16Array(planes.buffer, count * 4, count) };
    }
    performance.mark?.('noitamap.worldgen.claims');
    return { lattice, upload, liquidRuns };
  } catch { /* The source RGB buffers remain available to the reference path. */ }
}
