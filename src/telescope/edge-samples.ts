import { PERM_CLASSIC, PERM_CUSTOM, WANG_PARAMS_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { engineBiomeForColor, selectComponentForCell } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { resolveCellFull } from 'noita-telescope-full-pixels/engine_resolve/chunk_wobble.js';
import { K0, topo0Config, surfaceNoisePhase, resolveTopo0Pixel } from 'noita-telescope-full-pixels/engine_resolve/topo0_resolve.js';
import type { edgeLatticeWindow } from './native-edge-patch';
import { worldKernel, type WorldKernel } from './world-kernel';

type Window = ReturnType<typeof edgeLatticeWindow>;
type Field = { worldSize: number; seed: number; biomeData: { pixels: Uint32Array } };
type Sample = (x: number, y: number, center: number, left: number, top: number, count: number) => number;

const size = 64, area = size * size, block = 32;
const params = Float32Array.from(WANG_PARAMS_BY_ID.flat());
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const noise = (color: number) => engineBiomeForColor(color)?.noiseBiomeEdges !== false;
let active = 0, used = false;

/** A 256px patch with a 32px halo spans 32 lattice intervals. The supplied
 * window adds 16 cells on each side. Keep just the first 64 rows and columns,
 * including their original wrapped samples and absolute world coordinates. */
function upload(engine: WorldKernel, window: Window) {
  const { left, top, cols, rows, cov, mat } = window;
  if (!Number.isInteger(left) || !Number.isInteger(top) || !Number.isInteger(cols) || !Number.isInteger(rows) ||
      Math.abs(left) > 60000 || Math.abs(top) > 60000 ||
      cols < size || rows < size || cols > size + 1 || rows > size + 1 ||
      !(cov instanceof Float32Array) || !(mat instanceof Uint16Array) ||
      mat.length !== rows * cols || cov.length !== mat.length) return false;
  const ptr = engine.input_ptr(512 + 6 * area + params.byteLength);
  if (!ptr || ptr % 4) return false;
  const memory = engine.memory.buffer;
  const table = new Uint8Array(memory, ptr, 512);
  table.set(PERM_CLASSIC);
  table.set(PERM_CUSTOM, 256);
  const values = new Float32Array(memory, ptr + 512, area);
  const ids = new Uint16Array(memory, ptr + 512 + area * 4, area);
  new Float32Array(memory, ptr + 512 + area * 6, params.length).set(params);
  if (cols === size) {
    values.set(cov.subarray(0, area));
    ids.set(mat.subarray(0, area));
  } else for (let i = 0; i < size; i++) {
    const at = i * cols;
    values.set(cov.subarray(at, at + size), i * size);
    ids.set(mat.subarray(at, at + size), i * size);
  }
  return true;
}

/** Each complete block belongs to one physical chunk. The original wobble
 * resolver only probes different neighbors within 42px of an edge. */
function touchesBoundary(pixels: Uint32Array, width: number, cx: number, cy: number, color: number,
  x: number, y: number, vertical: boolean) {
  const tx = x & 511, ty = y & 511;
  const dx = tx < 42 ? -1 : tx + block - 1 > 470 ? 1 : 0;
  const dy = vertical ? 0 : ty < 42 ? -1 : ty + block - 1 > 470 ? 1 : 0;
  const nextX = (cx + dx + width) % width;
  const nextY = Math.min(47, Math.max(0, cy + dy));
  return (dx && (pixels[cy * width + nextX] & 0xffffff) !== color) ||
    (dy && (pixels[nextY * width + cx] & 0xffffff) !== color) ||
    (dx && dy && (pixels[nextY * width + nextX] & 0xffffff) !== color);
}

/** One upload per patch. Reuse the worker's 32px material blocks, preserving
 * cancellation points and the scalar path for unsupported or obsolete work. */
export function edgeSamples(window: Window, field: Field, covered: Uint8Array,
  fallback: (x: number, y: number) => number, engine = worldKernel()) {
  const { seed, worldSize: width, biomeData: { pixels } } = field;
  if (!littleEndian || typeof engine?.edge_samples !== 'function' || (width !== 64 && width !== 70) ||
      pixels.length !== 48 * width || covered.length !== pixels.length) return;
  const ticket = ++active;
  try {
    if (!upload(engine, window)) return;
  } catch { return; }
  const { left, top } = window;
  const center = width * 256;
  const sample = engine.edge_samples as Sample;
  const phase = surfaceNoisePhase(seed);
  const cell = { cx: 0, cy: 0, color: 0 };
  const map = { w: width, colorAt: (x: number, y: number) => pixels[y * width + x] & 0xffffff };
  const upper = { w: width, colorAt: (x: number) => pixels[x] & 0xffffff };
  const lower = { w: width, colorAt: (x: number) => pixels[47 * width + x] & 0xffffff };

  return (dest: Int16Array, x: number, y: number) => {
    if (ticket !== active || dest.length !== block * block || x % block || y % block ||
        !Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > 500000 || Math.abs(y) > 500000) return false;
    const cx = (((x + center) >> 9) % width + width) % width;
    const raw = (y + 7168) >> 9;
    if (raw < -48 || raw >= 96) return false;
    const cy = Math.min(47, Math.max(0, raw)), vertical = raw !== cy;
    const index = cy * width + cx, color = pixels[index] & 0xffffff;
    const biome = engineBiomeForColor(color);
    const mixed = biome?.noiseBiomeEdges !== false && touchesBoundary(pixels, width, cx, cy, color, x, y, vertical);
    if (!biome?.supported || (vertical && biome.topo !== 2) || (!vertical && biome.topo === 2 && !covered[index])) {
      if (mixed) return false;
      dest.fill(-1);
      return true;
    }
    // A mixed block below the surface blend can contain both procedural
    // and Wang material, regardless of which side owns its top-left pixel.
    if (biome.topo !== 2 && (!mixed || y + 0.5 <= K0.SURFACE_BLEND_Y)) {
      // The surface's physical lookup truncates the shifted pixel center.
      // Across a negative X boundary the last pixel can use a different chunk.
      if (mixed || (x + center < 0 && (x & 511) + block >= 512)) return false;
      // Scene-only biomes have no terrain contribution in the scalar
      // resolver. Mixed borders above still need their neighboring donor.
      if (biome.paintsNothing || !biome.bands.length) { dest.fill(0); return true; }
      const cfg = topo0Config(biome);
      const neighbor = engineBiomeForColor(pixels[cy * width + (cx + width - 1) % width] & 0xffffff);
      const opts = { worldSeed: seed, subX: 0, physCfg: cfg, leftCfg: neighbor ? topo0Config(neighbor) : null };
      for (let i = 0; i < dest.length; i++) {
        const wx = x + (i & 31), wy = y + (i >> 5);
        opts.subX = Math.trunc(wx + center + 0.5) & 511;
        dest[i] = Math.max(0, resolveTopo0Pixel(biome, cfg, phase, wx, wy, opts));
      }
      return true;
    }
    let materials: Float32Array;
    try {
      if (!sample(x, y, center, left, top, params.length / 3)) return false;
      const output = engine.output_ptr();
      if (!output || output % 4 || engine.output_len() !== block * block * 4) return false;
      materials = new Float32Array(engine.memory.buffer, output, block * block);
    } catch { return false; }
    if (!used) {
      used = true;
      performance.mark?.('noitamap.worldgen.edges');
    }
    // An explicit Wang material or air has a nonpositive code. Positive
    // values are exact densities for the existing biome-specific band rules.
    if (!mixed) {
      for (let i = 0; i < materials.length; i++) {
        const value = materials[i];
        dest[i] = value <= 0 ? -value :
          Math.max(0, selectComponentForCell(biome, x + (i & 31), y + (i >> 5), value));
      }
      return true;
    }
    // The two vertical worlds broadcast the terminal rows. Only X wraps on
    // the map pitch, while wobble and material noise keep absolute world Y.
    const bmap = raw < 0 ? upper : raw > 47 ? lower : map;
    // Beneath the surface blend the wobbled chunk alone supplies the
    // depth ratio. Reuse it instead of resolving the same seam again.
    const opts = { worldSeed: seed };
    for (let i = 0; i < materials.length; i++) {
      const wx = x + (i & 31), wy = y + (i >> 5);
      const tx = wx & 511, ty = wy & 511;
      let target = biome;
      if (tx < 42 || ty < 42 || tx > 470 || ty > 470) {
        resolveCellFull(bmap, wx, wy, noise, cell);
        target = engineBiomeForColor(cell.color);
        if (!target?.supported || (vertical && target.topo !== 2)) { dest[i] = -1; continue; }
        if (target.topo === 2 && !vertical && !covered[cell.cy * width + cell.cx]) { dest[i] = -1; continue; }
      }
      if (target.topo !== 2) {
        dest[i] = wy + 0.5 <= K0.SURFACE_BLEND_Y ? fallback(wx, wy) :
          Math.max(0, resolveTopo0Pixel(target, topo0Config(target), phase, wx, wy, opts));
        continue;
      }
      const value = materials[i];
      dest[i] = value <= 0 ? -value : Math.max(0, selectComponentForCell(target, wx, wy, value));
    }
    return true;
  };
}
