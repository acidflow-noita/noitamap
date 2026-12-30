import { MATERIAL_NAMES_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { createWorldGridSampler } from '../../telescope/world-material-sampler';
import { createLiquidSurfacePainter, findLiquidSurfaces } from '../../telescope/liquid-surfaces';
import type { MaskBounds } from '../mask-index';
import { capture } from '../static-sources.json';
import movement from '../../telescope/material-movement.json';
import { adhesive } from '../../telescope/material-flow.json';
import { FIXED_BOUNDARY, STATIC_AIR } from './boundary';
import { solve } from './solver';
import { COLS, GW, GH, WIDTH, HEIGHT, PAD, OPEN, snowy, intersects, prepareEntrances,
  type EntranceInput, type EntranceJob, type EntranceRoom } from './entrance-samples';

export type { EntranceInput } from './entrance-samples';
export interface EntrancePatch extends MaskBounds {
  /** Solver words in world-aligned room bounds. before[i] is the cell
   * replaced by edits[i], including STATIC_AIR inside the authored room. */
  edits: Uint32Array;
  before: Uint16Array;
}

const WATER = MATERIAL_NAMES_BY_ID.indexOf('water') + 1;
const SNOW = MATERIAL_NAMES_BY_ID.indexOf('snow') + 1;
const kind = new Uint8Array(FIXED_BOUNDARY + 1);
kind.set(movement);
for (const code of adhesive) kind[code] = 2;
kind[FIXED_BOUNDARY] = 2;
kind[STATIC_AIR] = 1;
const AIR = kind.indexOf(1);
const mobile = (v: number) => v === WATER || v === SNOW;
const INDEX = 0x3fffff;

type Source = Pick<EntranceInput, 'biomePixels' | 'materialAt' | 'owned'>;

// Material sampling receives absolute PW coordinates. The cropped lattice
// already includes its halo and retains the same 10-pixel sampling phase.
function sampler(job: EntranceJob, room: EntranceRoom) {
  const at = (x: number, y: number) => (y - room.row) * GW + x - room.col;
  return createWorldGridSampler({ seed: job.seed, worldSize: COLS, biomeData: { pixels: job.biomePixels } },
    { cval: (x, y) => room.cov[at(x, y)], mval: (x, y) => room.mat[at(x, y)] },
    (x, y) => job.covered[y * COLS + x]);
}

// Match the source that the CPU painter and terrain shader actually display.
// A raw Wang sample alone misses water inserted at the straightened surface,
// leaving stray wet pixels after the rest of the pool has drained. Read only
// the local 1:10 grid, with a guard for runs spanning adjacent lattice rows.
function sourceLevels(input: Source, bounds: EntranceRoom, scratch: Uint8ClampedArray) {
  const { cov, mat, row } = bounds;
  const col = bounds.col - Math.floor(bounds.x / capture.worldWidth + .5) * (capture.worldWidth / 10);
  const runs = findLiquidSurfaces({ GW, GH, cov, mat }, new Set([WATER - 1]), COLS);
  if (!runs.length) return;
  for (const s of runs) {
    s.left += col * 10; s.right += col * 10; s.y += row * 10;
    if (s.sourceY !== undefined) s.sourceY += row * 10;
  }
  const changes = new Map<number, number>();
  createLiquidSurfacePainter(runs, capture.worldWidth)(scratch, bounds.x, bounds.y, WIDTH, PAD + OPEN,
    (x, y) => input.owned?.(x, y) === false ? -1 : input.materialAt(x, y), () => 0,
    (index, id) => changes.set(index, id + 1));
  return changes;
}

async function resolveRoom(input: Source, room: EntranceRoom, scratch: Uint8ClampedArray) {
  const { rim, support, blockers, x, y, width, height } = room;
  const bounds = { x, y, width, height };
  const levels = sourceLevels(input, room, scratch);
  const read = (i: number) => {
    const x = bounds.x + i % WIDTH, y = bounds.y + Math.floor(i / WIDTH);
    if (!snowy(input.biomePixels, x, y) || input.owned?.(x, y) === false) return 0;
    const code = levels?.get(i) ?? input.materialAt(x, y) + 1;
    return mobile(code) || code === AIR || kind[code] === 2 ? code : 0;
  };
  if (!rim.some(i => read(i) === WATER)) return;

  const cells = new Uint16Array(WIDTH * HEIGHT), seen = new Uint8Array(cells.length);
  // Only the verified room supplies traversable static air. Other stamps,
  // overlaps, authored scenes and unknown samples are protected boundaries.
  for (let i = 0; i < support.length; i += 3) {
    cells.fill(support[i + 2], support[i], support[i + 1]);
    seen.fill(1, support[i], support[i + 1]);
  }
  for (let i = 0; i < blockers.length; i += 2) {
    cells.fill(0, blockers[i], blockers[i + 1]);
    seen.fill(1, blockers[i], blockers[i + 1]);
  }

  // Follow only touching loose snow and water from the opening. A separate
  // pocket in the same window must not be simulated or used as support.
  const queue: number[] = [];
  function visit(i: number) {
    if (seen[i]) return;
    seen[i] = 1;
    const value = cells[i] = read(i);
    if (mobile(value)) queue.push(i);
  }
  for (const i of rim) if (cells[i + WIDTH] === STATIC_AIR) visit(i);
  if (!queue.some(i => cells[i] === WATER)) return;
  let left = WIDTH, right = 0, top = HEIGHT;
  for (const i of queue) {
    const x = i % WIDTH, y = Math.floor(i / WIDTH);
    if (!x || x === WIDTH - 1 || !y || y >= PAD + OPEN) return;
    left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y);
    for (let j = i - WIDTH; j <= i + WIDTH; j += WIDTH) {
      visit(j - 1); visit(j); visit(j + 1);
    }
  }
  // Include the drop and its support. Only air and fixed cells outside
  // the collected bodies are eligible. Unknown support stops the solver.
  for (let y = Math.max(0, top - 8); y < PAD + OPEN; y++)
    for (let x = Math.max(0, left - 8); x <= Math.min(WIDTH - 1, right + 8); x++) {
      const i = y * WIDTH + x;
      if (seen[i]) continue;
      const code = read(i);
      if (!mobile(code)) cells[i] = code;
    }
  let incomplete = false;
  const edits = await solve(cells, bounds, bounds, kind, AIR, () => { incomplete = true; });
  // A missing worker asset is retryable. Do not cache an empty correction
  // or publish a Daily with only some rooms settled.
  if (!edits) throw new Error('Entrance material solver unavailable');
  if (incomplete || !edits.length) return;
  const before = new Uint16Array(edits.length);
  let landed = false;
  for (let i = 0; i < edits.length; i++) {
    const code = edits[i] >>> 22;
    const previous = before[i] = cells[edits[i] & INDEX];
    if ((!mobile(code) && code !== AIR) || (!mobile(previous) && previous !== STATIC_AIR && previous !== AIR)) return;
    if (previous === STATIC_AIR && code === WATER) landed = true;
  }
  if (landed) return { ...bounds, edits, before };
}

// Adjacent rooms have overlapping sampling halos. Reject a disputed
// settlement as a whole, never publish half of a material transfer.
function independent(patches: EntrancePatch[]) {
  const reject = new Set<EntrancePatch>();
  const key = (p: EntrancePatch, word: number) => {
    const i = word & INDEX;
    return (p.y + Math.floor(i / p.width)) * capture.bounds.width + p.x + i % p.width;
  };
  for (let i = 0; i < patches.length; i++) {
    const a = patches[i];
    for (let j = i + 1; j < patches.length; j++) {
      const b = patches[j];
      if (!intersects(a, b)) continue;
      const used = new Set<number>();
      for (const word of a.edits) used.add(key(a, word));
      if (b.edits.some(word => used.has(key(b, word)))) {
        reject.add(a); reject.add(b);
      }
    }
  }
  return patches.filter(p => !reject.has(p));
}

export async function solveEntranceJob(job: EntranceJob, source?: EntranceInput): Promise<EntrancePatch[]> {
  const patches: EntrancePatch[] = [];
  const scratch = new Uint8ClampedArray(WIDTH * (PAD + OPEN) * 4);
  for (const room of job.rooms) {
    if (source?.current?.() === false) return [];
    const input = source ?? { biomePixels: job.biomePixels, materialAt: sampler(job, room) };
    const patch = await resolveRoom(input, room, scratch);
    if (patch) patches.push(patch);
  }
  return independent(patches);
}

/** The CPU baker reuses its exact material reader. Both paths use the
 * same aperture, surface repair, fixed simulation window and edit filter. */
export async function entranceGravity(input: EntranceInput): Promise<EntrancePatch[]> {
  const patches: EntrancePatch[] = [];
  for (const job of await prepareEntrances(input)) {
    patches.push(...await solveEntranceJob(job, input));
    if (input.current?.() === false) return [];
  }
  return patches;
}
