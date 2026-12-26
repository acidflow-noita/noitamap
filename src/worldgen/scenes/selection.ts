/** Scene rules adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm.
 * MIT license in ../wands/LICENSE.txt. */
import { isCompiledScan, uniformSceneCorner } from '../../telescope/scene-corners';
import type { BiomeLayout } from '../biome-layout';
import { NollaPrng } from '../nolla';
import type { SceneIndex } from './keys';

type Layout = Omit<BiomeLayout, 'orbs'>;
type Entry = {
  name: string;
  prob: number;
  color_material?: Record<string, readonly string[]>;
};
export type SceneInfo = {
  width: number;
  height: number;
  isCosmetic: boolean;
  hasAir?: boolean;
  hasBiomeFill?: boolean;
};
type Placement = {
  type: 'pixel_scene';
  x: number; y: number; width: number; height: number;
  name: string; key: string; variantKey: string; material: string | null;
  backgroundArt?: string | null;
};

type Rules = {
  current: () => Record<string, SceneInfo>;
  names: Record<number, string>;
  key: SceneIndex;
  general: ReadonlySet<string>;
  wang: Record<string, string>;
  lookup: (layout: Layout, x: number, y: number, ng: boolean, mode: string, noise?: boolean) =>
    { biome: string | null };
  // The full edition already applies its room offsets in the spawn callback.
  pyramid?: { g_pixel_scene_02: readonly Entry[]; g_pixel_scene_04: readonly Entry[] };
  full?: {
    backgrounds: Record<string, Record<string, string>>;
    tiles: Record<string, number>;
    fill: (biome: string) => number | undefined;
  };
};

const altars = new Set(['wand_altar', 'wand_altar_vault', 'potion_altar', 'potion_altar_vault']);

export function createSceneSelector({ current, names, key, general, wang, lookup, pyramid, full }: Rules) {
  // Both rolls reseed from absolute coordinates. Reuse the state instead of
  // allocating one RNG per attempt, including rooms rejected at a boundary.
  const random = new NollaPrng(0);

  function suffix(map: Layout, info: SceneInfo, biome: string, name: string,
    x: number, y: number, ng: number, mode: string) {
    if (!full || altars.has(name)) return '';
    const missing = info.hasBiomeFill && full.tiles[biome] === undefined;
    if (!missing && !info.hasAir) return '';
    const under = lookup(map, x + info.width / 2, y + info.height / 2, ng > 0, mode, true).biome;
    if (!under || under === biome || (!missing && full.fill(under) === undefined)) return '';
    return '@' + under;
  }

  function loadPixelScene(map: Layout, biome: string, name: string, _seed: number, ng: number,
    x: number, y: number, skipCosmetic = true, bounds = true, mode = 'normal'): Placement | null {
    const id = key(biome, name);
    const info = current()[id];
    if (!info || (skipCosmetic && info.isCosmetic)) return null;
    if (bounds && biome && lookup(map, x, y, ng > 0, mode).biome !== biome) return null;
    const { width, height } = info;
    let paint = biome;
    if ((name !== 'the_end_shop' && general.has(name)) || ((!biome || biome === 'general') && altars.has(name))) {
      paint = 'general';
    } else if (!biome || biome === 'general') {
      paint = lookup(map, x + width / 2, y + height / 2, ng > 0, mode, true).biome || 'general';
    }
    const variantKey = 'biome=' + paint + suffix(map, info, paint, name, x, y, ng, mode);
    return full
      ? { key: id, variantKey, name, backgroundArt: full.backgrounds[biome]?.[name] ?? null,
        width, height, x, y, material: null, type: 'pixel_scene' }
      : { key: id, variantKey, name, width, height, x, y, material: null, type: 'pixel_scene' };
  }

  function corner(map: Layout, x: number, y: number, biome: string, fast: boolean, ng: number, mode: string) {
    const direct = fast ? uniformSceneCorner(map, x, y, names) : undefined;
    return (direct === undefined ? lookup(map, x, y, ng > 0, mode, true).biome : direct) === biome;
  }

  function loadRandomPixelScene(map: Layout, biome: string, list: readonly Entry[], seed: number, ng: number,
    x: number, y: number, skipCosmetic = true, mode = 'normal'): Placement | null {
    if (!list?.length) return null;
    if (pyramid && biome === 'pyramid') {
      if (list === pyramid.g_pixel_scene_02) x += 6;
      else if (list === pyramid.g_pixel_scene_04) x -= 5;
    }
    // Preserve signed pool totals and subtraction order around RNG thresholds.
    let total = 0;
    for (let i = 0; i < list.length; i++) total += list[i].prob;
    let value = random.ProceduralRandom(seed + ng, x, y) * total;
    for (let i = 0; i < list.length; i++) {
      const { prob, name, color_material: colors } = list[i];
      if (prob <= 0) continue;
      if (!(value <= prob)) { value -= prob; continue; }
      if (name === '') return null;
      const id = key(biome, name);
      const info = current()[id];
      if (!info || (skipCosmetic && info.isCosmetic)) return null;
      const { width, height } = info;
      const fast = !!full && ng === 0 && mode === 'normal' && isCompiledScan(map);
      if (!corner(map, x, y, biome, fast, ng, mode) ||
          !corner(map, x + width, y, biome, fast, ng, mode) ||
          !corner(map, x, y + height, biome, fast, ng, mode) ||
          !corner(map, x + width, y + height, biome, fast, ng, mode)) return null;

      let variantKey = '', material = null;
      if (colors) {
        // Each colour uses the same location and therefore the same roll.
        const roll = random.ProceduralRandom(seed + ng, x + 11, y - 21);
        const keys = Object.keys(colors).sort((a, b) => parseInt(a, 16) - parseInt(b, 16));
        for (const color of keys) {
          const choices = colors[color];
          material = choices[Math.ceil(roll * choices.length) - 1];
          variantKey += color + '=' + wang[material] + '&';
        }
      }
      variantKey += 'biome=' + biome + suffix(map, info, biome, name, x, y, ng, mode);
      return full
        ? { key: id, backgroundArt: full.backgrounds[biome]?.[name] ?? null, name, width, height,
          x, y, material, type: 'pixel_scene', variantKey }
        : { key: id, name, width, height, x, y, material, type: 'pixel_scene', variantKey };
    }
    return null;
  }

  return { loadPixelScene, loadRandomPixelScene };
}
