import { MATERIAL_NAMES_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { latticeSamples, type SampledLattice } from '../../telescope/world-material-sampler';
import { WORLD_TOP } from '../../telescope/terrain-metadata';
import type { StaticTerrainMask } from '../../telescope/static-terrain-mask';
import type { LiveLiquidInput } from '../live-source';
import type { MaskBounds } from '../mask-index';
import { BASIN_ROWS, EMPTY_BASIN, type BasinPlacements } from '../basin-placements';
import { capture, holyMountains } from '../static-sources.json';
import { STATIC_AIR } from './boundary';
import { templeBasins } from './temple-roofs';
import type { EntrancePatch } from './entrance-gravity';

export interface EntranceInput {
  seed: number;
  lattice: SampledLattice;
  biomePixels: Uint32Array;
  sceneData: { staticMasks?: readonly StaticTerrainMask[]; scenes: readonly MaskBounds[] };
  liveBasins: BasinPlacements;
  loadScene: LiveLiquidInput['loadScene'];
  /** Unmodified terrain before powder or other material corrections. */
  materialAt(x: number, y: number): number;
  owned?(x: number, y: number): boolean;
  current?(): boolean;
}

// One compact, transferable job per world. No references into generation or
// archive buffers survive preparation. Only the 10-pixel lattice and support
// geometry cross the worker boundary, never individual full-resolution cells.
export interface EntranceJob {
  pw: number;
  seed: number;
  biomePixels: Uint32Array<ArrayBuffer>;
  covered: Uint8Array<ArrayBuffer>;
  rooms: EntranceRoom[];
}
export interface EntranceRoom extends MaskBounds {
  col: number; row: number;
  cov: Float32Array<ArrayBuffer>; mat: Uint16Array<ArrayBuffer>;
  rim: Uint32Array<ArrayBuffer>; support: Uint32Array<ArrayBuffer>;
  blockers: Uint32Array<ArrayBuffer>;
}
type Preparation = Omit<EntranceInput, 'materialAt' | 'owned'>;
const WATER = MATERIAL_NAMES_BY_ID.indexOf('water') + 1;
const CHUNK = 512;
export const PAD = 128, WIDTH = CHUNK + 2 * PAD, HEIGHT = PAD + BASIN_ROWS;
export const OPEN = -holyMountains.offsetY, COLS = capture.worldWidth / CHUNK;
// Eight lattice samples around the fixed world window cover the warp,
// surface joins, and the painter's extra support sample below each run.
export const GW = Math.ceil(WIDTH / 10) + 16, GH = Math.ceil((PAD + OPEN) / 10) + 16;
const SNOWCAVE = GENERATOR_CONFIG.snowcave.color & 0xffffff;

export function snowy(pixels: Uint32Array, x: number, y: number) {
  const col = Math.floor((x + capture.worldWidth / 2) / CHUNK);
  const row = Math.floor((y - WORLD_TOP) / CHUNK);
  return (pixels[row * COLS + ((col % COLS) + COLS) % COLS] & 0xffffff) === SNOWCAVE;
}

export function intersects(a: MaskBounds, b: MaskBounds) {
  return a.x < b.x + b.width && a.y < b.y + b.height && b.x < a.x + a.width && b.y < a.y + a.height;
}

function stamped(m: StaticTerrainMask, i: number) {
  return ((m.bits[i >> 3] | (m.airBits?.[i >> 3] ?? 0)) & (1 << (i & 7))) !== 0;
}

// Only a generated cell directly above the first stamped air in a column
// can open into the room. Never walk through the roof or a filled bowl.
function opening(mask: StaticTerrainMask, stamp: Uint16Array) {
  const rim: number[] = [];
  for (let x = 0; x < CHUNK; x++) {
    for (let y = 0; y <= OPEN; y++) {
      const p = y * CHUNK + x;
      if (!stamped(mask, p)) continue;
      if (stamp[p] === STATIC_AIR) rim.push((PAD + y - 1) * WIDTH + PAD + x);
      break;
    }
  }
  return Uint32Array.from(rim);
}

// Encode only contacted intervals. The one dry template is shared by every
// matching room in a job, including any protected non-paintable pixels.
function template(mask: StaticTerrainMask, stamp: Uint16Array) {
  const spans: number[] = [];
  for (let y = 0; y < BASIN_ROWS; y++) {
    for (let x = 0; x < CHUNK;) {
      const p = y * CHUNK + x;
      if (!stamped(mask, p)) { x++; continue; }
      const from = x++, code = stamp[p];
      while (x < CHUNK && stamped(mask, y * CHUNK + x) && stamp[y * CHUNK + x] === code) x++;
      const start = (y + PAD) * WIDTH + PAD + from;
      spans.push(start, start + x - from, code);
    }
  }
  return { rim: opening(mask, stamp), support: Uint32Array.from(spans) };
}

// Clip neighboring masks and authored scenes before crossing the worker
// boundary. Do not copy texture bytes or whole scene lists into a job.
function protect(input: Preparation, active: StaticTerrainMask, b: MaskBounds) {
  const spans: number[] = [];
  function add(s: MaskBounds, m?: StaticTerrainMask) {
    if (m === active || !intersects(b, s)) return;
    const left = Math.max(b.x, s.x), right = Math.min(b.x + b.width, s.x + s.width);
    const bottom = Math.min(b.y + b.height, s.y + s.height);
    for (let y = Math.max(b.y, s.y); y < bottom; y++) {
      const base = (y - b.y) * WIDTH - b.x;
      if (!m) { spans.push(base + left, base + right); continue; }
      const row = (y - m.y) * m.width - m.x;
      for (let x = left; x < right;) {
        if (!stamped(m, row + x)) { x++; continue; }
        const from = x++;
        while (x < right && stamped(m, row + x)) x++;
        spans.push(base + from, base + x);
      }
    }
  }
  for (const m of input.sceneData.staticMasks ?? []) add(m, m);
  for (const s of input.sceneData.scenes) add(s);
  return Uint32Array.from(spans);
}

// Reject water on the far side of a stamped wall before transferring any
// room. Snowy Depths uses a warp scale at most one. Three lattice cells
// cover the displacement and nearest-sample rounding at this aperture.
function nearOpening(grid: ReturnType<typeof latticeSamples>, mask: StaticTerrainMask, rim: Uint32Array) {
  let lastX: number | undefined, lastY: number | undefined;
  for (const i of rim) {
    const col = Math.floor((mask.x - PAD + i % WIDTH + capture.worldWidth / 2 + 5.5) / 10);
    const row = Math.floor((mask.y - PAD + Math.floor(i / WIDTH) - WORLD_TOP + 5.5) / 10);
    if (col === lastX && row === lastY) continue;
    lastX = col; lastY = row;
    for (let y = row - 3; y <= row + 3; y++)
      for (let x = col - 3; x <= col + 3; x++) if (grid.mval(x, y) === WATER) return true;
  }
  return false;
}

function latticeWindow(grid: ReturnType<typeof latticeSamples>, b: MaskBounds) {
  const col = Math.floor((b.x + capture.worldWidth / 2) / 10) - 8;
  const row = Math.floor((b.y - WORLD_TOP) / 10) - 8;
  const cov = new Float32Array(GW * GH), mat = new Uint16Array(GW * GH);
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
    cov[y * GW + x] = grid.cval(col + x, row + y);
    mat[y * GW + x] = grid.mval(col + x, row + y);
  }
  return { col, row, cov, mat };
}

export async function prepareEntrances(input: Preparation): Promise<EntranceJob[]> {
  const { seed, lattice, sceneData, liveBasins, biomePixels } = input;
  if (!liveBasins.size || !sceneData.staticMasks?.length || lattice.GW * 10 !== capture.worldWidth ||
      biomePixels.length !== COLS * 48 || input.current?.() === false) return [];
  const grid = latticeSamples(lattice);
  const candidates = new Map<number, boolean>();
  const rooms = templeBasins({ seed, scenes: [], liveBasins, loadScene: input.loadScene });
  const jobs = new Map<number, EntranceJob>();
  const templates = new Map<number, { mask: StaticTerrainMask; value: ReturnType<typeof template> }>();
  for (const mask of sceneData.staticMasks) {
    // Keep wet rooms untouched until interaction and displacement of the
    // existing liquid are modeled.
    if (mask.width !== CHUNK || mask.height !== 300 || liveBasins.get(mask.x + ',' + mask.y)?.key !== EMPTY_BASIN ||
        !snowy(biomePixels, mask.x, mask.y)) continue;
    const pw = Math.floor(mask.x / capture.worldWidth + .5);
    const gx = Math.floor((mask.x - pw * capture.worldWidth + capture.worldWidth / 2) / 10);
    const gy = Math.floor((mask.y - WORLD_TOP) / 10);
    const key = gy * lattice.GW + gx;
    if (!candidates.has(key)) {
      let water = false;
      for (let y = gy - 4; y <= gy + Math.ceil(OPEN / 10) + 4 && !water; y++)
        for (let x = gx - 4; x <= gx + Math.ceil(CHUNK / 10) + 4; x++)
          if (grid.mval(x, y) === WATER) { water = true; break; }
      candidates.set(key, water);
    }
    if (!candidates.get(key)) continue;
    let entry = templates.get(pw);
    if (!entry || entry.mask.bits !== mask.bits || entry.mask.airBits !== mask.airBits) {
      const stamp = await rooms?.read(mask);
      if (input.current?.() === false) return [];
      if (!stamp) throw new Error('Entrance support template unavailable');
      entry = { mask, value: template(mask, stamp.cells) };
      templates.set(pw, entry);
    }
    if (!nearOpening(grid, mask, entry.value.rim)) continue;
    let job = jobs.get(pw);
    if (!job) {
      job = { pw, seed, biomePixels: new Uint32Array(biomePixels),
        covered: new Uint8Array(lattice.chunkCovered), rooms: [] };
      jobs.set(pw, job);
    }
    const b = { x: mask.x - PAD, y: mask.y - PAD, width: WIDTH, height: HEIGHT };
    job.rooms.push({ ...b, ...entry.value, ...latticeWindow(grid, b), blockers: protect(input, mask, b) });
  }
  return [...jobs.values()];
}

export function entranceTransfers(job: EntranceJob): ArrayBuffer[] {
  const buffers = new Set([job.biomePixels.buffer, job.covered.buffer]);
  for (const room of job.rooms)
    for (const data of [room.mat, room.cov, room.rim, room.support, room.blockers]) buffers.add(data.buffer);
  return [...buffers];
}

export async function solveEntrances(job: EntranceJob): Promise<EntrancePatch[]> {
  const { solveEntranceJob } = await import('./entrance-gravity');
  return solveEntranceJob(job);
}
