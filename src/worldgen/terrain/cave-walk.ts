/**
 * Adapted from noita-telescope-vm/js/engine_resolve/bitmap_caves.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import type { CaveSettings } from './cave-settings';

export type CaveGrid = { W: number; H: number; data: Float32Array; node94: number };
type RandomState = { s: number };
export type CaveWalk = (settings: CaveSettings, grid: CaveGrid, random: RandomState) => boolean;
export const CAVE_UNIT = 4.656612875e-10;
const F = Math.fround;
const hooks = globalThis as typeof globalThis & {
  NOSPAWN?: boolean;
  S8VARIANT?: number;
  STAMP_HOOK?(kind: 'min' | 'lerp', x: number, y: number, radius: number, target: number): void;
  CAVE_HOOK?(index: number, state: RandomState): void;
  PHASE_HOOK?(phase: 'A' | 'B' | 'C', grid: CaveGrid): void;
  PLACE_TRACE?: { i: number; flag: number; x: number; y: number; depth: number; surfDone: number }[];
};

// Schrage's MINSTD decomposition keeps both products in signed range.
// Caves normalize seeds separately from gameplay and consume whole draws.
// Keep this in the cave module so surface workers do not import the sky worker.
export function nextCaveState(value: number) {
  const q = (value / 127773) | 0;
  const next = Math.imul(16807, value - q * 127773) - 2836 * q;
  return next > 0 ? next : next + 2147483647;
}

function uniform(state: RandomState) {
  state.s = nextCaveState(state.s);
  return state.s * CAVE_UNIT;
}

function skip(state: RandomState, draws: number) {
  let value = state.s;
  for (let i = 0; i < draws; i++) value = nextCaveState(value);
  state.s = value;
}

const integer = (state: RandomState, lo: number, hi: number) => lo - Math.trunc((hi - lo + 1) * -uniform(state));
const blend = (lo: number, hi: number, t: number) => F(F(F(hi - lo) * F(t)) + lo);
const range = (state: RandomState, lo: number, hi: number) => blend(F(lo), F(hi), uniform(state));
const clamp = (n: number, lo: number, hi: number) => n < lo ? lo : n > hi ? hi : n;

/** Clip the brush once. Integer squared distances fit exactly and the
 * engine's intervening single-precision rounding stays in the blend. */
function stamp(g: CaveGrid, x: number, y: number, radius: number, target: number, mix: boolean, taper = false) {
  hooks.STAMP_HOOK?.(mix ? 'lerp' : 'min', x, y, radius, target);
  const { W, H, data } = g;
  if (!(radius > 1)) {
    if (x >= 0 && x < W && y >= 0 && y < H && target < data[y * W + x]) data[y * W + x] = target;
    return;
  }
  const r = Math.trunc(radius + .5), r2 = F(radius * radius);
  const left = Math.max(-x, -r), right = Math.min(W - 1 - x, r);
  const top = Math.max(-y, -r), bottom = Math.min(H - 1 - y, r);
  const delta = F(target - 1), fading = taper && y < 25;
  let strength = 1;
  if (fading) {
    const t = F(y / 25), t2 = F(t * t), t4 = F(t2 * t2);
    strength = F(t4 * t4);
  }
  for (let dy = top; dy <= bottom; dy++) {
    const row = (y + dy) * W + x, dy2 = dy * dy;
    for (let dx = left; dx <= right; dx++) {
      const d2 = dx * dx + dy2;
      if (d2 > r2) continue;
      const i = row + dx, weight = F(F(r2 - d2) / r2);
      if (mix) data[i] = blend(data[i], F(target), F(weight * weight));
      else {
        let value = F(F(weight * delta) + 1);
        if (fading) value = F(F(F(value - 1) * strength) + 1);
        if (value < data[i]) data[i] = value;
      }
    }
  }
}

function walk(st: RandomState, grid: CaveGrid, x: number, y: number, depth: number, steps: number,
  direction: number, stepY: number, reroll: number, budget: { remaining: number }) {
  const wobble = uniform(st) * 101 < 50;
  const base = F((2 + Math.trunc(uniform(st) * 4)) / 5);
  const start = F(range(st, 0, .2) * base), a = F(range(st, 1, 3.5) * base);
  const b = F(range(st, 1, 3.5) * base), end = F(range(st, 0, .2) * base);
  // Even an exhausted child consumes all six initial draws.
  let px = F(x), py = F(y), sinceReroll = 0;
  for (let i = 0; i <= steps; i++) {
    const cx = Math.trunc(px), cy = Math.trunc(py);
    if (cx < 0 || cy < 0 || cx >= grid.W || cy >= grid.H || depth <= 0) break;
    const t = F(i / steps);
    let e: number;
    if (t < F(.2)) e = F(F(t / F(.2)) * depth);
    else if (t > F(.6)) e = F(F(.7) - F(F(F(t - F(.6)) / F(.6)) * F(.7)));
    else e = blend(depth, F(.7), F(t - F(.2)) / .40000003576278687);
    let radius: number;
    if (t < F(.3)) radius = blend(start, a, t / F(.3));
    else if (t > F(.6)) radius = blend(b, end, F(t - F(.6)) / F(.6));
    else radius = blend(a, b, F(t - F(.3)) / F(.3));
    let target = F(F(1 - e) + F(F(F(uniform(st)) * F(.35)) - .25));
    if (wobble) target = F(target * F(F(F(uniform(st)) * .32000002264976501) + F(.35)));
    stamp(grid, cx, cy, radius, clamp(target, 0, 1), false, true);
    py = F(py + stepY);
    if (!hooks.NOSPAWN && F(uniform(st)) < F(.05)) skip(st, 3);
    let offset = uniform(st) * 101 < 25 ? -1 : 0;
    if (uniform(st) * 101 < 25) offset++;
    const step = range(st, Math.min(direction, 0), Math.max(direction, 0));
    px = F(px + clamp(F(step + offset), -1, 1));
    sinceReroll++;
    const variant = hooks.S8VARIANT;
    if (sinceReroll >= (variant === 1 ? 50 : 51)) {
      if (reroll > F(uniform(st))) {
        direction = range(st, -1, 1);
        sinceReroll = 0;
      } else if (variant === 2) sinceReroll = 0;
    }
    if (budget.remaining > 0 && F(F(uniform(st)) * 100) < 2) {
      budget.remaining--;
      const distance = F(range(st, -50, 0) + F(steps - i));
      walk(st, grid, cx, cy, depth, distance, -direction, stepY, reroll, budget);
    }
  }
}

const surfaceFactors = [[.1, .5], [.75, 1], [1.07, 1.2]];

function caves(cfg: CaveSettings, g: CaveGrid, st: RandomState) {
  const { W, H } = g;
  const count = integer(st, cfg.caveCount[0], cfg.caveCount[1]);
  const surface = integer(st, cfg.surfaceCaves[0], cfg.surfaceCaves[1]);
  let surfDone = 0, flag = 0, prevX = 0, prevY = 0;
  for (let i = 0; i < count; i++) {
    hooks.CAVE_HOOK?.(i, st);
    let depth = range(st, cfg.caveStrength[0], cfg.caveStrength[1]);
    let x: number, y: number;
    if (!flag) {
      y = Math.trunc(blend(F(H * F(.07)), F(H * F(.33)), uniform(st)));
      x = Math.trunc(blend(5, W - 5, uniform(st)));
      if (surfDone < surface) {
        const width = F(W / surface), span = F(width * F(.45));
        const base = Math.trunc(W / surface) * i + Math.trunc(blend(-span, span, uniform(st)));
        x = clamp(base + Math.trunc(blend(-span, span, uniform(st))), 5, W - 5);
        y = Math.trunc(uniform(st) * 6);
        const factors = surfaceFactors[-Math.trunc(uniform(st) * -3)];
        depth = F(depth * range(st, factors[0], factors[1]));
        surfDone++;
        flag = 1;
      }
    } else {
      x = prevX + Math.trunc(blend(F(W * F(-.01)), F(W * F(.01)), uniform(st)));
      y = prevY + Math.trunc(blend(F(H * F(.05)), F(H * F(.25)), uniform(st)));
      flag = 0;
    }
    prevX = x;
    prevY = y;
    hooks.PLACE_TRACE?.push({ i, flag, x, y, depth: +depth.toFixed(4), surfDone });
    uniform(st);
    const dy = F(H - y);
    let length = blend(F(dy * F(.15)), F(dy * F(.96)), uniform(st));
    const direction = range(st, -1, 1);
    let stepY = F(F(F(uniform(st)) * F(.4)) + F(.1));
    if (uniform(st) * 101 < 33) stepY = F(stepY + .5);
    let reroll = F(uniform(st));
    const budget = { remaining: integer(st, cfg.caveChilds[0], cfg.caveChilds[1]) };
    if (uniform(st) * 101 < 10) budget.remaining += Math.trunc(uniform(st) * 8);
    if (flag) {
      length = blend(F(dy * F(.45)), F(dy * F(.96)), uniform(st));
      uniform(st);
      budget.remaining += integer(st, cfg.surfaceCaveChilds[0], cfg.surfaceCaveChilds[1]);
      if (uniform(st) * 101 < 20) budget.remaining += 2 + Math.trunc(uniform(st) * 5);
    }
    if (uniform(st) * 101 < 50) reroll = 0;
    if (uniform(st) * 101 < 50) reroll = F(reroll * reroll);
    walk(st, g, x, y, depth, F(length / stepY), F(direction * direction), stepY, reroll, budget);
  }
}

function mountains(cfg: CaveSettings, g: CaveGrid, st: RandomState) {
  const count = integer(st, cfg.mountainCount[0], cfg.mountainCount[1]);
  for (let i = 0; i < count; i++) {
    const y0 = Math.trunc(F(F(g.H * F(.1)) * F(uniform(st))));
    const x = 5 + Math.trunc((g.W - 9) * uniform(st));
    let radius = range(st, cfg.mountainSize[0], cfg.mountainSize[1]);
    let target = 1.5, lastY = y0 + 15 + Math.trunc(uniform(st) * 11);
    if (uniform(st) * 101 < 20) {
      target = range(st, 1.5, 1.75);
      lastY = y0;
    }
    for (let y = y0; y <= lastY; y++) {
      stamp(g, x, y, radius, target, true);
      radius = F(radius + range(st, .5, 1));
      if (uniform(st) * 101 < 50) target = F(target * range(st, .97, 1));
    }
  }
}

function blobs(cfg: CaveSettings, g: CaveGrid, st: RandomState) {
  const count = integer(st, cfg.blobCount[0], cfg.blobCount[1]);
  for (let i = 0; i < count; i++) {
    const y = 25 + Math.trunc((g.H - 29) * uniform(st));
    const x = 5 + Math.trunc((g.W - 9) * uniform(st));
    const target = range(st, cfg.blobStrength[0], cfg.blobStrength[1]);
    stamp(g, x, y, range(st, cfg.blobRadius[0], cfg.blobRadius[1]), target, true);
  }
}

function startingPaths(g: CaveGrid, st: RandomState) {
  let side = uniform(st) * 101 < 50 ? -1 : 1;
  for (let i = 0; i < 2; i++, side = -side) {
    const offset = i ? range(st, 25, 75) : range(st, 3.5, 35);
    let x = F(offset * side + g.W * .5), y = 0;
    const count = integer(st, 120, 200);
    let radius = range(st, 1, 4), depth = range(st, .1, .2), drift = range(st, 1.25, 3.5) * side;
    for (let j = 0; j < count; j++) {
      const target = F(range(st, .75, 1) * depth);
      const r = F(range(st, .65, 1) * radius);
      stamp(g, Math.trunc(x), Math.trunc(y), r, target, false);
      y = F(y + range(st, .95, 1.05));
      depth = F(range(st, .99, 1) * depth);
      radius = clamp(F(range(st, .5, 1.5) * radius), .75, 4);
      drift = clamp(F(drift + range(st, -.25, .25)), -2.5, 2.5);
      x = F(x + drift);
      if (uniform(st) * 101 < 5) skip(st, 3);
    }
  }
}

/** Exact fallback for unsupported kernels and tracing. A partial kernel
 * can supply the first pass only. Each following pass owns the same RNG. */
export function generateCaves(cfg: CaveSettings, g: CaveGrid, state: RandomState, nativeWalk?: CaveWalk) {
  if (!nativeWalk?.(cfg, g, state)) caves(cfg, g, state);
  hooks.PHASE_HOOK?.('A', g);
  mountains(cfg, g, state);
  hooks.PHASE_HOOK?.('B', g);
  blobs(cfg, g, state);
  hooks.PHASE_HOOK?.('C', g);
  // Structures place no pixels in this texture. Only draw order affects
  // the subsequent pair of paths, including one extra draw per template.
  if (cfg.structures) for (const s of cfg.structures) {
    const count = integer(state, s.countMin, s.countMax);
    skip(state, count * (s.templated ? 5 : 4));
  }
  if (cfg.doBeginningPaths) startingPaths(g, state);
}
