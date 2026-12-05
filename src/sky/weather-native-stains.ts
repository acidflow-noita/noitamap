export type WeatherStainMode = 0 | 1 | 2;

/** Noita's liquid_stains modes for the materials emitted by scripts/init.lua. */
export function weatherStainMode(material: string): WeatherStainMode {
  if (material === 'water') return 1;
  if (material === 'slush' || material === 'slime' || material === 'blood') return 2;
  return 0;
}

/** The Graphics RGB from materials.xml when the emitted cell's texture sample is unavailable. */
export function weatherBasePigmentRgb(material: string): number | undefined {
  switch (material) {
    case 'blood': return 0x830000;
    case 'slush': return 0xb5ceff;
    case 'slime': return 0xb8376d;
  }
}

type TargetMaterial = { id?: string; cell_type: string; stainable: boolean; liquid_sand?: boolean };

// One bit per Telescope MATERIAL_NAMES_BY_ID entry, from public/assets/full_materials.json.
// A set bit identifies stainable solid or sand-type terrain. Self-staining liquid is handled below.
const stainableTerrain = Uint32Array.of(
  0xffffe1e0, 0x0000000f, 0x20000000, 0xf1fe0000, 0xcfffffff,
  0x7ff9ffff, 0x7fbbffff, 0x800ffef6, 0xffffff91, 0xfffe7dff,
  0x001ff3ff, 0xff00000c, 0xffffffff, 0xefffffff, 0x00020007,
);
const bloodMaterialId = 94;
const materialCount = 466;

/** A known, non-air material in Telescope's native material table. */
export function isWeatherMaterialId(id: number | undefined): id is number {
  return id !== undefined && Number.isInteger(id) && id > 0 && id < materialCount;
}

// CLiquidCell's slime update checks the cell overhead after moving down. For
// an unattached cell, this is liquid_sand && !liquid_sand_never_box2d, state 3.
const sandSupport = Uint32Array.of(
  0x0fffe1e0, 0x0000000f, 0x20000000, 0xf1fc0000, 0xcfffffff,
  0x8009fff7, 0x28180000, 0x80000000, 0x00e00011, 0x81fe3100,
  0x001ff382, 0xff00000c, 0xfffffe03, 0x0febffff, 0x00020000,
);

/** Material eligibility for an already settled grain. An ID alone cannot identify a moving or attached cell. */
export function isWeatherSandSupport(id: number | undefined): boolean {
  return isWeatherMaterialId(id) && (sandSupport[id >>> 5] & (1 << (id & 31))) !== 0;
}

/** Accept a verified material record or Telescope material ID. Captured RGBA does not identify a material. */
export function canWeatherStain(source: string, target: number | TargetMaterial | undefined): boolean {
  if (target === undefined || weatherStainMode(source) === 0) return false;
  if (typeof target === 'number') {
    if (!isWeatherMaterialId(target)) return false;
    if (source === 'blood' && target === bloodMaterialId) return true;
    return (stainableTerrain[target >>> 5] & (1 << (target & 31))) !== 0;
  }
  if (!target.stainable) return false;
  return target.cell_type === 'solid' || (target.cell_type === 'liquid' &&
    (target.liquid_sand === true || (source === 'blood' && target.id === source)));
}

/** CLiquidCell::stain contact, 0x70ce40. -1 skips contact, 0 is left, 1 is right, 2 is down. */
export function weatherStainNeighbor(mode: WeatherStainMode, nextRandom: () => number): -1 | 0 | 1 | 2 {
  if (mode === 0 || (nextRandom() & 127) < 95) return -1;
  return (nextRandom() % 3) as 0 | 1 | 2;
}

const f32 = Math.fround;

/** One native contact when both material colors are known. Colors use Noita's packed ARGB order. */
export function weatherStainColor(mode: WeatherStainMode, original: number, current: number, pigment?: number): number {
  if (mode === 0 || (mode === 2 && pigment === undefined)) return current >>> 0;
  let target = (pigment ?? 0) >>> 0;
  const weight = mode === 1 ? f32(0.1) : f32(0.2);
  if (mode === 1) {
    const darken = (shift: number) => Math.trunc(f32(f32(f32(((original >>> shift) & 255) / 255) * f32(0.7)) * 255));
    target = ((original & 0xff000000) | (darken(16) << 16) | (darken(8) << 8) | darken(0)) >>> 0;
  }
  if (target === (current >>> 0)) return current >>> 0;
  const inverse = f32(1 - weight);
  const blend = (shift: number) => Math.trunc(f32(((target >>> shift) & 255) * weight)) +
    Math.trunc(f32(((current >>> shift) & 255) * inverse));
  return ((current & 0xff000000) | (blend(16) << 16) | (blend(8) << 8) | blend(0)) >>> 0;
}

// The worker can retain a single contact count per terrain pixel. These alpha values compose
// over its displayed artwork. The native intermediate RGB rounding needs the original texel.
const waterAlpha = Uint8Array.from({ length: 256 }, (_, n) => Math.round(255 * 0.3 * (1 - 0.9 ** n)));
const pigmentAlpha = Uint8Array.from({ length: 256 }, (_, n) => Math.round(255 * (1 - 0.8 ** n)));

/** ImageData Uint32 color for repeated contacts of one source pigment on opaque terrain. */
export function weatherStainOverlay(mode: WeatherStainMode, contacts: number, pigmentRgb?: number): number {
  const n = Math.min(255, Math.max(0, Math.trunc(contacts)));
  if (mode === 0 || !n) return 0;
  if (mode === 1) return (waterAlpha[n] << 24) >>> 0;
  if (pigmentRgb === undefined) return 0;
  return ((pigmentAlpha[n] << 24) | ((pigmentRgb & 255) << 16) | (pigmentRgb & 0xff00) |
    ((pigmentRgb >>> 16) & 255)) >>> 0;
}
