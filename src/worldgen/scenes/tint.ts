/** Scene rules adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm.
 * MIT license in ../wands/LICENSE.txt. */
import { channelDistance } from '../tile-colors';

export type Pixels = Uint8Array | Uint8ClampedArray;
export type Palette = {
  tiles: Record<string, number>;
  background: Record<string, number>;
  convert: Record<number, number>;
  settings: Record<string, unknown>;
  full?: {
    terrain: (name: string) => number | undefined;
    material: (name: string) => number | undefined;
  };
};
const solidAir = new Set([
  'the_end_shop', 'cavern', 'friendroom', 'eyespot', 'altar_snowcastle_capsule',
  'altar_vault_capsule', 'altar_snowcave_capsule', 'tower_start', 'solid_wall_hidden_cavern',
  'watercave_layout_1', 'watercave_layout_2', 'watercave_layout_3', 'watercave_layout_4', 'watercave_layout_5',
]);

/** The flat layer can cover solid terrain. The textured layer carries its
 * own transparency mask, so authored air is independent of what lies below. */
export function sceneColors(palette: Palette, name: string, target: string) {
  const { background, tiles, full } = palette;
  const authored = solidAir.has(name) ? 255 : 0;
  const at = full ? target.indexOf('@') : -1;
  const main = at < 0 ? target : target.slice(0, at);
  const under = at < 0 ? '' : target.slice(at + 1);
  const color = full
    ? full.material(main) ?? tiles[main] ?? (under ? full.material(under) ?? tiles[under] : undefined) ?? 0xff00ff
    : tiles[main] || 0xff00ff;
  let bg = background[main] ?? (under ? background[under] : undefined) ?? 0;
  const base = (under ? full?.terrain(under) : undefined) ?? full?.terrain(main);
  if (base !== undefined && channelDistance(base, bg) <= 24) {
    const dark = (shift: number) => Math.round(((base >>> shift) & 255) * .45) << shift;
    bg = dark(16) | dark(8) | dark(0);
  }
  // The Hiisi shop cuts through the neighboring platforms. Its FORCE AIR
  // mask already clears them. Leave the room art and biome visible behind it.
  const sideCavern = name === 'side_cavern_left' || name === 'side_cavern_right';
  const air = !sideCavern && (base !== undefined || main === 'snowcastle') ? 255 : authored;
  return { main, under, color, bg, authored, air };
}

export function recolorPixelScene(original: Pixels, marker: number, replacement: number) {
  const out = new Uint8Array(original);
  marker &= 0xffffff;
  const red = marker >>> 16;
  for (let i = 0; i < out.length; i += 4) {
    if (out[i] !== red || (red << 16 | out[i + 1] << 8 | out[i + 2]) !== marker) continue;
    out[i] = replacement >>> 16;
    out[i + 1] = replacement >>> 8;
    out[i + 2] = replacement;
  }
  return out;
}

export function tint(palette: Palette, name: string, original: Pixels, biome: string) {
  const { color, bg, air } = sceneColors(palette, name, biome);
  const out = new Uint8Array(original);
  const convert = palette.settings.recolorMaterials ? palette.convert : undefined;
  // Keep RGB below transparent pixels. Further passes can inspect it.
  for (let i = 0; i < out.length; i += 4) {
    const r = out[i], g = out[i + 1], b = out[i + 2];
    let value;
    if (r === g && r === b && r) value = color;
    else if (r === 0 && g === 0 && b === 66) {
      out[i + 3] = air;
      value = bg;
    } else {
      if (!convert || !(r | g | b)) continue;
      value = convert[r << 16 | g << 8 | b];
      if (!value) continue;
    }
    out[i] = value >>> 16;
    out[i + 1] = value >>> 8;
    out[i + 2] = value;
  }
  return out;
}
