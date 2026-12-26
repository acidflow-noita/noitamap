/**
 * Static room sequence derived from Lymm's noita-telescope (MIT, copyright
 * 2026 Lymm). See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import type { PixelScene } from '../telescope/telescope-adapter';
import { type BiomeLayout, getWorldSize } from './biome-layout';
import { NollaPrng } from './nolla';
import { appendStaticItems, type DailyPotion, type GenerateWand, type StaticItem } from './static-items';
import { stampFixedScenes, stampSplicedScenes, type Stamp, type SceneOptions } from './static-scenes';

type MapData = Omit<BiomeLayout, 'orbs'>;
type StaticRules = {
  settings: SceneOptions;
  basins: ReadonlySet<number>;
  sceneOnly?: ReadonlySet<number>;
  generate: GenerateWand;
  dailyPotion: DailyPotion;
  load: (map: MapData, biome: string, name: string, seed: number, ng: number, x: number, y: number,
    skipCosmetic: boolean, checkBounds: boolean, mode: string) => PixelScene | null;
};

const friends = [[6, 11], [8, 19], [-10, 9], [-21, 8], [-22, 22], [-10, 25]];
const stash = [[-6, 0], [-6, 16], [5, 17], [-8, 22]];
const waterCave = [
  [184, 96, 142, 386], [340, 329, 142, 386], [144, 385, 182, 96],
  [170, 384, 182, 96], [184, 96, 142, 386],
];

function seedRooms(random: NollaPrng, stamp: Stamp, pois: StaticItem[], seed: number, shift: number, all: boolean) {
  const right = random.ProceduralRandom(seed, 0, 0) > 0.5;
  const side = right ? 'right' : 'left';
  // The hourglass cavern is absolute. Friend rooms and the hidden stash
  // repeat in each horizontal world, even when fixed art is switched off.
  if (all) stamp('snowcastle_cavern', 'side_cavern_' + side, right ? 1486 : -2510, 5120);
  random.SetRandomSeed(seed, 24, 32);
  const chosen = random.Random(1, 6) - 1;
  for (let i = 0; i < friends.length; i++) {
    const biome = 'friend_' + (i + 1);
    const x = friends[i][0] * 512 + shift, y = friends[i][1] * 512;
    stamp(biome, i === chosen ? 'cavern' : 'friendroom', x, y);
    if (i === chosen) pois.push({ type: 'item', item: 'gourd', x: x + 256, y: y + 350, biome });
  }
  const [col, row] = stash[Math.floor(random.ProceduralRandom(seed, 1240, -750) * 4)];
  stamp('solid_wall_hidden_cavern', 'solid_wall_hidden_cavern', col * 512 + shift - 30, row * 512);
  if (shift === 0) {
    const layout = Math.floor(random.ProceduralRandom(seed, -2048, 515) * 5);
    stamp('watercave', 'watercave_layout_' + (layout + 1), -2048, 515);
    const [hx, hy, fx, fy] = waterCave[layout];
    pois.push({ type: 'item', item: 'heart', x: hx - 2048, y: hy + 515, biome: 'watercave' },
      { type: 'item', item: 'full_heal', x: fx - 2048, y: fy + 515, biome: 'watercave' });
  }
  return side;
}

// [depth, first column, number of columns] in the order the basins load.
const regular = [[2, -3, 7], [5, -4, 8], [9, -5, 10], [12, -4, 7], [16, -5, 9], [20, -6, 11], [25, -6, 9]];
const nightmare = [[2, -7, 14], [7, -7, 14], [12, -7, 13], [20, -7, 14], [25, -6, 9]];
const plus = [[2, -4, 7], [5, -4, 7], [12, -4, 7], [20, -4, 9], [25, -6, 9]];
const liquids: Record<number, string> = { 5: '_water', 8: '_blood', 11: '_oil', 13: '_radioactive', 15: '_lava' };

export function createStaticPlacements({ settings, basins, sceneOnly, generate, dailyPotion, load }: StaticRules) {
  return function addStaticPixelScenes(seed: number, ng: number, pw: number, plane: number, map: MapData,
    skipCosmetic = false, perks: Record<string, unknown> = {}, daily = false, mode = 'normal') {
    const hard = mode === 'nightmare', width = getWorldSize(ng > 0, mode), shift = pw * width * 512;
    const option = settings.enableStaticPixelScenes;
    const pixelScenes: PixelScene[] = [], pois: StaticItem[] = [];
    const stamp: Stamp = (biome, name, x, y) => {
      const scene = load(map, biome, name, seed, ng, x, y, skipCosmetic, false, mode);
      if (scene) pixelScenes.push(scene);
    };

    stampFixedScenes(stamp, map.pixels, width, ng, hard, pw, plane, option, sceneOnly);
    let hiisiHourglassPosition = null;
    if (plane === 0) {
      const random = new NollaPrng(0);
      if (ng === 0 && !hard)
        hiisiHourglassPosition = seedRooms(random, stamp, pois, seed, shift, option === 'all');
      for (const [depth, start, count] of ng !== 0 ? plus : hard ? nightmare : regular) {
        const base = (depth + 14) * width + width / 2;
        for (let col = start; col < start + count; col++) {
          if (!basins.has(map.pixels[base + col] & 0xffffff)) continue;
          const x = col * 512 + shift, y = depth * 512;
          let suffix = '_ending';
          if (y <= 12000) {
            random.SetRandomSeed(seed + ng, x, y);
            suffix = liquids[random.Random(1, 50)] ?? '';
          }
          stamp('temple', 'altar_top' + suffix, x, y - 40);
        }
      }
    }
    stampSplicedScenes(stamp, settings, !!sceneOnly, ng, hard);
    appendStaticItems(pois, seed, ng, shift, plane, mode, daily, perks, !!sceneOnly, generate, dailyPotion, settings);
    return { pixelScenes, pois, hiisiHourglassPosition };
  };
}
