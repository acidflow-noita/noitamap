/**
 * Adapted from noita-telescope-vm/js/engine_resolve/band_select.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

import { MATERIAL_NAMES_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import type { EngineBiome, RareBand } from './engine-biomes';
import { ComputeMagicValueFromDoubles } from './simplex';
export { engineBiomeForColor } from './engine-biomes';
export { computeMaterialNoiseDensity } from './wang-lookup';

const F = Math.fround, INV71 = F(1 / 71);
const fraction = (value: number) => F(value - Math.floor(value));
const bits = new DataView(new ArrayBuffer(4));
function asFloat(word: number) {
  bits.setUint32(0, word);
  return bits.getFloat32(0);
}

// Hash large products using the same float32 words as the GPU program.
const scalar = asFloat(0x3a84cd4e);
const xSeed = asFloat(0x3a89ce48), ySeed = asFloat(0x3acbdc41), radiusSeed = asFloat(0x3aa32fcf);
function polka(x: number, y: number, rule: RareBand) {
  const cx = Math.floor(x), cy = Math.floor(y);
  const a = F(F(cx - F(Math.floor(F(cx * INV71)) * 71)) + 26);
  const b = F(F(cy - F(Math.floor(F(cy * INV71)) * 71)) + 161);
  const base = F(F(b * b) * F(a * a));
  if (rule.prob <= fraction(F(base * scalar))) return 0;
  const radius = F(F(F(rule.phi - rule.plo) * fraction(F(base * radiusSeed))) + rule.plo);
  if (!(radius > 0)) return 0;
  const scale = F(2 / radius), offset = F(scale - 1), spread = F(scale - 2);
  const dx = F(F(spread * fraction(F(base * xSeed))) + F(F(F(x - cx) * scale) - offset));
  const dy = F(F(spread * fraction(F(base * ySeed))) + F(F(F(y - cy) * scale) - offset));
  const u = F(dx * dx), v = F(dy * dy);
  const distance = rule.boxed ? F(F(v * v) + F(u * u)) : F(v + u);
  if (distance >= 1) return 0;
  const value = F(1 - distance);
  return F(F(value * value) * value);
}

function accepts(rule: RareBand, x: number, y: number) {
  const rx = F(F(x * rule.sx) + rule.ox), ry = F(F(y * rule.sy) + rule.oy);
  if (rule.perlin) {
    const n = F(ComputeMagicValueFromDoubles(rx, ry));
    if (!(rule.rmin < n && n <= rule.rmax)) return false;
  }
  if (!rule.polka) return true;
  const n = polka(rx, ry, rule);
  return rule.rmin < n && n <= rule.rmax;
}

type Bands = Pick<EngineBiome, 'setMin' | 'setMax' | 'bands'>;
export function selectComponentForCell(biome: Bands | null, x: number, y: number, density: number) {
  if (!biome || !(biome.setMin <= density && density <= biome.setMax)) return -1;
  const fx = F(x), fy = F(y);
  // Preserve the first matching band. Band maxima are exclusive, while
  // both vertical limits and the upper bound of a rare test are inclusive.
  for (let i = 0; i < biome.bands.length; i++) {
    const band = biome.bands[i];
    if (band.limY && !(band.limY[0] <= fy && fy <= band.limY[1])) continue;
    const p = band.addP;
    const value = p ? F(F(ComputeMagicValueFromDoubles(F(fx * p[0]), F(fy * p[1]))) + density) : density;
    if (!(band.min <= value && value < band.max)) continue;
    if (!band.rare || accepts(band.rare, fx, fy)) return band.mat;
  }
  return -1;
}

const names: readonly string[] = MATERIAL_NAMES_BY_ID;
export function materialNameForId(id: number) {
  return id >= 0 && id < names.length ? names[id] : null;
}
let ids: Map<string, number> | undefined;
export function materialIdForName(name: string) {
  if (!ids) {
    ids = new Map();
    for (let i = 0; i < names.length; i++) if (names[i]) ids.set(names[i], i);
  }
  return ids.get(name) ?? -1;
}
