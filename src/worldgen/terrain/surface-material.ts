/**
 * Adapted from noita-telescope-vm/js/engine_resolve/topo0_resolve.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { ComputeMagicValueFromDoubles, SimplexNoise1234 } from './simplex';
import { getModifierGrid, sampleModifier, bitmapNoiseNodeOffset } from './bitmap-caves';
import { nextCaveState } from './cave-walk';
import { carveDensity, carveDensityType3 } from './material-noise';
import { selectComponentForCell } from './material-bands';
import type { EngineBiome, SurfaceSettings } from './engine-biomes';

const F = Math.fround;
export const K0 = {
  SURFACE_BLEND_Y: 380, BLEND_DENOM: 41, MAT_GATE: F(.51), CARVE_GATE: F(.85),
  HALF_F: .5, TWO_F: 2, ONE_F: 1,
  MOD_FREQ: .49162514, MOD_YOFF: 6.86e-7, MOD_SCALE: F(.1), MOD_BLEND: F(.495),
  MAT_FREQ: .05243442, MAT_BIAS: .1, SEED_MUL_X: 1.312e-5, SEED_MUL_Y: 2.331e-5,
};

export interface SurfaceConfig extends SurfaceSettings {
  insideOffsetBySeed: boolean;
  depthBlend: boolean;
  modifier?: { kind: string; value: number; gridKey: string | null; offsetX?: number };
}
export interface SurfaceOptions {
  worldSeed?: number;
  subX?: number;
  physCfg?: SurfaceConfig | null;
  leftCfg?: SurfaceConfig | null;
}

const configurations = new WeakMap<EngineBiome, SurfaceConfig>();
export function topo0Config(biome: EngineBiome): SurfaceConfig;
export function topo0Config(biome: EngineBiome | null): SurfaceConfig | null;
export function topo0Config(biome: EngineBiome | null) {
  if (!biome) return null;
  const existing = configurations.get(biome);
  if (existing) return existing;
  const t = biome.t0;
  const config = {
    ...t, insideNoiseType: 5, insideOffsetBySeed: false, depthBlend: false,
    modifier: { kind: t.modKind, value: t.modValue, gridKey: t.gridKey ?? null },
  };
  configurations.set(biome, config);
  return config;
}

export function surfaceNoisePhase(worldSeed: number) {
  let s = Math.floor(worldSeed >= 2147483646 ? worldSeed * .5 : worldSeed);
  for (let i = 0; i < 3; i++) s = nextCaveState(s);
  return F(F(s * 2 ** -31) * 200000) - 100000;
}

const matrixA = F(.84147), matrixB = F(.5403);
const steps = [F(2.02), F(2.33), F(2.01)];
type Noise = (x: number, y: number) => number;
function fbm4(x: number, y: number, sample: Noise) {
  let value = F(F(sample(x, y)) * .5), weight = .25;
  for (let i = 0; i < 3; i++) {
    const u = F(F(F(matrixA * x) + F(matrixB * y)) * steps[i]);
    const v = F(F(F(matrixB * x) + F(-matrixA * y)) * steps[i]);
    value = F(value + F(F(sample(u, v)) * weight));
    x = u;
    y = v;
    weight *= .5;
  }
  return F(value / .9375);
}

// Only edge mode two uses four float32 octaves, and only for its upper line.
// Keep the bottom simplex inputs and the final heights in double precision.
type Line = [number, number];
export function surfaceLine(cfg: SurfaceSettings, phase: number, worldX: number, out: Line = [0, 0]) {
  const top = cfg.startY, bottom = cfg.endY;
  if (cfg.edge === 0) {
    out[0] = top;
    out[1] = bottom;
  } else if (cfg.edge === 3) {
    const slope = (worldX - cfg.slopeStartX) * cfg.slopeDelta;
    out[0] = top + slope;
    out[1] = bottom + slope;
  } else {
    const x = cfg.freq * (phase + worldX), y = top * cfg.freq;
    const noise = cfg.edge === 2 ? fbm4(F(x), F(y), ComputeMagicValueFromDoubles) : ComputeMagicValueFromDoubles(x, y);
    out[0] = noise * cfg.low + top;
    out[1] = ComputeMagicValueFromDoubles(x, bottom * cfg.freq) * cfg.high + bottom;
  }
  return out;
}

export function caveDepthRatio(cfg: SurfaceSettings, phase: number, x: number, y: number,
  left?: SurfaceSettings | null, subX?: number, physical?: SurfaceSettings | null) {
  const near = y <= K0.SURFACE_BLEND_Y;
  const line = surfaceLine(near && physical ? physical : cfg, phase, x);
  let top = line[0], bottom = line[1];
  if (near && left && subX !== undefined && subX < 42) {
    surfaceLine(left, phase, x, line);
    const factor = F(1 - F(subX / K0.BLEND_DENOM));
    top = (line[0] - top) * factor + top;
    bottom = (line[1] - bottom) * factor + bottom;
  }
  if (y <= top) return 0;
  if (bottom <= y || bottom === top) return 1;
  return F((y - top) / (bottom - top));
}

export function materialNoise(cfg: SurfaceConfig, x: number, y: number, seed = 0) {
  let sx = x * K0.MAT_FREQ * cfg.insideScaleX + K0.MAT_BIAS + cfg.insideOffX;
  let sy = y * K0.MAT_FREQ * cfg.insideScaleY + K0.MAT_BIAS + cfg.insideOffY;
  if (cfg.insideOffsetBySeed) {
    sx += (seed | 0) * K0.SEED_MUL_X;
    sy += (seed | 0) * K0.SEED_MUL_Y;
  }
  const sample = cfg.insideNoiseType === 5 ? ComputeMagicValueFromDoubles :
    cfg.insideNoiseType === 8 ? SimplexNoise1234 : null;
  if (!sample) throw Error('Unsupported material noise type ' + cfg.insideNoiseType);
  let n = cfg.insideFBM ? fbm4(F(sx), F(sy), sample) : F(sample(F(sx), F(sy)));
  if (cfg.insideSquared) n = F(n * n);
  const lo = cfg.insideScaleMin, hi = cfg.insideScaleMax;
  if (cfg.insideClamped) {
    if (n < lo) n = lo;
    if (n > hi) n = hi;
  }
  return cfg.insideScaled ? F(F(F(hi - lo) * F(F(n * .5) + .5)) + lo) : n;
}

export function densityModifier(cfg: SurfaceConfig, x: number, y: number, gridOffsetX = 0, seed = 0) {
  const mod = cfg.modifier;
  if (!mod || mod.kind === 'none') return 1;
  if (mod.kind === 'grid') {
    const grid = mod.gridKey && getModifierGrid(seed, mod.gridKey);
    if (!grid) return 1;
    const n = sampleModifier(grid, x, y);
    return n > 0 ? n : null;
  }
  if (mod.kind !== 'const' && mod.kind !== 'empty') throw Error('Unsupported cave modifier ' + mod.kind);
  let value = mod.kind === 'empty' ? 0 : mod.value;
  if (value < 1) {
    const offset = mod.offsetX ?? (mod.kind === 'empty' ? bitmapNoiseNodeOffset(seed) : gridOffsetX);
    const gx = F((x * K0.MOD_FREQ + offset) * K0.MOD_SCALE);
    const gy = F((offset * K0.MOD_YOFF + y * K0.MOD_FREQ) * K0.MOD_SCALE);
    const noise = F(ComputeMagicValueFromDoubles(gx, gy));
    value = F(value + F(F(noise * F(1 - value)) * K0.MOD_BLEND));
  }
  return value > 0 ? value : null;
}

export function evaluateCaveAndMaterial(cfg: SurfaceConfig, phase: number, x: number, y: number, opts: SurfaceOptions = {}) {
  const seed = opts.worldSeed || 0;
  const modifier = densityModifier(cfg, x, y, 0, seed);
  if (modifier === null) return 0;
  const ratio = caveDepthRatio(cfg, phase, x, y, opts.leftCfg, opts.subX, opts.physCfg);
  let density = F(ratio * modifier);
  if (density <= 0) return 0;
  let weight = 0, noise = 0, add = 0;
  if (density > K0.MAT_GATE && cfg.multPerlin !== 0) {
    weight = F(F(density - .5) * 2);
    noise = materialNoise(cfg, x, y, seed);
  }
  if (density > K0.CARVE_GATE) {
    add = cfg.insideAddValue;
    if (cfg.noiseType === 0) density = carveDensity(x, y, density);
    else if (cfg.noiseType === 3) density = carveDensityType3(x, y, density);
    else throw Error('Unsupported carve noise type ' + cfg.noiseType);
  }
  if (cfg.depthBlend) throw Error('Unsupported depth-blended surface');
  return F(F(F(F(cfg.multPerlin * weight) * noise) + F(cfg.multGradient * density)) + add);
}

export function resolveTopo0Pixel(biome: EngineBiome | null, cfg: SurfaceConfig, phase: number,
  x: number, y: number, opts: SurfaceOptions = {}) {
  if (!biome || !biome.bands.length || biome.paintsNothing) return -1;
  const density = evaluateCaveAndMaterial(cfg, phase, x + .5, y + .5, opts);
  return selectComponentForCell(biome, x, y, density);
}
