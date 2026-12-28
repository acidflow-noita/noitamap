import { PERM_CLASSIC, PERM_CUSTOM, WANG_PARAMS_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { engineBiomeForColor, selectComponentForCell } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { resolveCellFull } from 'noita-telescope-full-pixels/engine_resolve/chunk_wobble.js';
import { PYRAMID_COLOR } from './pyramid-plants';
import { pyramidCeilingColumns } from './vegetation-anchors';
import { worldKernel, type WorldKernel } from './world-kernel';
import type { TerrainSamples } from './compiled-material-grid';
import { pyramidRows as rows, readPyramidSamples, type PyramidJob } from './pyramid-job';

type Sampler = (x: number, y: number) => number;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const size = 64, area = size * size;
const params = Float32Array.from(WANG_PARAMS_BY_ID.flat());
const hasEdgeNoise = (color: number) => engineBiomeForColor(color)?.noiseBiomeEdges !== false;
const wrap = (n: number, limit: number) => (n % limit + limit) % limit;

/** A 512-pixel chunk occupies 51 or 52 lattice cells. Upload just its local
 * window and halo, retaining the native 10-pixel phase in parallel worlds.
 * The shader's lattice wraps on its true dimensions (including NG+ drift).
 * The columns and lookup coordinates remain absolute. */
function sampleInput(grid: TerrainSamples, columns: number[], x0: number, y0: number,
  center: number, engine?: WorldKernel) {
  const { GW, GH } = grid;
  if (GW < size || GH < size || !columns.length || columns.length > 64) return;
  const length = 512 + area * 6 + params.byteLength + columns.length * 4;
  const ptr = engine ? engine.input_ptr(length) : 0;
  if (engine && (!ptr || ptr % 4)) return;
  // input_ptr may grow the same Wasm memory as the borrowed grid.
  const { mat, cov } = grid;
  if ((!grid.sparse && mat.length !== GW * GH) || cov.length !== mat.length) return;
  const memory = engine ? engine.memory.buffer : new ArrayBuffer(length);
  const permutations = new Uint8Array(memory, ptr, 512);
  permutations.set(PERM_CLASSIC);
  permutations.set(PERM_CUSTOM, 256);
  const coverage = new Float32Array(memory, ptr + 512, area);
  const material = new Uint16Array(memory, ptr + 512 + area * 4, area);
  new Float32Array(memory, ptr + 512 + area * 6, params.length).set(params);
  new Int32Array(memory, ptr + 512 + area * 6 + params.byteLength, columns.length).set(columns);
  const left = wrap(Math.floor((x0 + center) / 10) - 6, GW);
  const top = Math.floor((y0 + 7168) / 10) - 6;
  if (grid.sparse) {
    const { index } = grid.sparse;
    for (let y = 0; y < size; y++) {
      const row = wrap(top + y, GH);
      for (let x = 0; x < size; x++) {
        const at = index(left + x < GW ? left + x : left + x - GW, row);
        coverage[y * size + x] = at < 0 ? 0 : cov[at];
        material[y * size + x] = at < 0 ? 0 : mat[at];
      }
    }
    return memory;
  }
  const first = Math.min(size, GW - left);
  for (let y = 0; y < size; y++) {
    const row = wrap(top + y, GH) * GW;
    const start = row + left;
    coverage.set(cov.subarray(start, start + first), y * size);
    material.set(mat.subarray(start, start + first), y * size);
    if (first < size) {
      coverage.set(cov.subarray(row, row + size - first), y * size + first);
      material.set(mat.subarray(row, row + size - first), y * size + first);
    }
  }
  return memory;
}

export function pyramidJob(seed: number, grid: TerrainSamples, x: number, y: number, worldSize: number): PyramidJob | undefined {
  if (!littleEndian) return;
  const columns = pyramidCeilingColumns(seed, x), center = worldSize * 256;
  const input = sampleInput(grid, columns, x, y, center);
  if (input) return { input, x, y, center, parameters: params.length / 3, columns: columns.length };
}

/** Keep the seeded row scan, biome selection and material band rules shared
 * with the JS path. Only the repeated topology-2 grid queries are batched.
 * The caller has checked that this chunk is a covered pyramid cell. */
export function pyramidSampler(seed: number, x0: number, y0: number, worldSize: number, pixels: Uint32Array,
  lattice: TerrainSamples, fallback: Sampler, kernel = worldKernel(), prepared?: Float32Array, occupancyOnly = false): Sampler {
  if (!littleEndian || !kernel || typeof kernel.pyramid_samples !== 'function') return fallback;
  const biome = engineBiomeForColor(PYRAMID_COLOR);
  if (!biome?.supported || biome.topo !== 2) return fallback;
  const columns = pyramidCeilingColumns(seed, x0);
  let data = prepared;
  if (!data || data.length !== rows * columns.length) {
    const center = worldSize * 256;
    try {
      if (!sampleInput(lattice, columns, x0, y0, center, kernel)) return fallback;
      data = readPyramidSamples(kernel, x0, y0, center, params.length / 3, columns.length);
    } catch { return fallback; }
  }
  if (!data) return fallback;
  const values = data;
  const positions = new Int16Array(512).fill(-1);
  for (let i = 0; i < columns.length; i++) positions[columns[i] - x0] = i;
  const map = { w: worldSize, colorAt: (x: number, y: number) => pixels[y * worldSize + x] & 0xffffff };
  const cell = { cx: 0, cy: 0, color: 0 };
  // A matching neighbour cannot trigger wobble. Probe a side or its
  // two corners only when one of the queried colours can actually differ.
  const cx = x0 / 512 + worldSize / 2, cy = y0 / 512 + 14;
  const different = (dx: number, dy: number) =>
    map.colorAt(wrap(cx + dx, worldSize), Math.max(0, Math.min(47, cy + dy))) !== PYRAMID_COLOR;
  const aligned = Number.isInteger(cx) && Number.isInteger(cy) &&
    !different(0, 0) && lattice.chunkCovered[cy * worldSize + wrap(cx, worldSize)];
  const left = !aligned || different(-1, 0), right = !aligned || different(1, 0);
  const top = !aligned || different(0, -1), bottom = !aligned || different(0, 1);
  // The plant scan tests solidity only. A guaranteed band with no
  // restrictions proves solidity if every earlier choice is also solid.
  const solid = occupancyOnly && biome.bands.every((b: { mat: number }) => b.mat > 0)
    && biome.bands.find((b: { limY: unknown; rare: unknown; addP: unknown }) => !b.limY && !b.rare && !b.addP);
  const lower = solid ? Math.max(solid.min, biome.setMin) : Infinity;
  const upper = solid ? Math.min(solid.max, biome.setMax) : -Infinity;
  return (x, y) => {
    const dx = x - x0, dy = y - y0, column = positions[dx];
    if (!(column >= 0 && dy >= 0 && dy < rows)) return fallback(x, y);
    // resolveCellFull only probes the neighbouring biomes in this border.
    if ((dx < 42 && left) || (dx > 470 && right) ||
        (dy < 42 && top) || (dy > 470 && bottom) ||
        ((dx < 42 || dx > 470) && (dy < 42 || dy > 470))) {
      resolveCellFull(map, x, y, hasEdgeNoise, cell);
      if (cell.color !== PYRAMID_COLOR || !lattice.chunkCovered[cell.cy * worldSize + cell.cx]) return fallback(x, y);
    }
    const value = values[dy * columns.length + column];
    if (value <= 0) return value === 0 ? 0 : -value;
    if (value >= lower && value < upper) return 1;
    return Math.max(0, selectComponentForCell(biome, x, y, value));
  };
}
