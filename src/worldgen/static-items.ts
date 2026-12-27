/**
 * Fixed item metadata and placement rules from noita-telescope (MIT,
 * copyright 2026 Lymm). See ../telescope/starting-equipment/LICENSE.txt.
 */
import { rollStartingLoadout } from '../telescope/starting-equipment/loadout.js';
import type { POI } from '../telescope/telescope-adapter';
import { NollaPrng } from './nolla';
import type { SceneOptions } from './static-scenes';

type Stat = number | string;
type Wand = [
  name: string, sprite: string, tipX: number, tipY: number, deck: number, actions: number,
  reload: Stat, wait: Stat, spread: Stat, speed: number, charge: Stat, mana: Stat,
  casts?: string[], cards?: string[],
];
const fixed = {
  colour: ['Colour Experimental Wand', 'experimental_wand_2', 12, -0.5, 10, 1,
    '0.67 - 1.0', 20, 0, 1, '100 - 200', '500 - 600', [],
    ['UNIDENTIFIED', 'SPITTER_TIER_3', 'UNIDENTIFIED', 'SPITTER_TIER_3', 'UNIDENTIFIED', 'SPITTER_TIER_3',
      'COLOUR_INVIS', 'SPITTER_TIER_3', 'COLOUR_RAINBOW', 'SPITTER_TIER_3']],
  conditional: ['IfElse Experimental Wand', 'experimental_wand_1', 9, -0.5, 14, 1,
    '0.5 - 0.67', 5, 0, 1, '200 - 300', '500 - 600', [],
    ['BLOODLUST', 'IF_HALF', 'ROCKET_TIER_3', 'IF_ELSE', 'GRENADE_TIER_3', 'IF_END']],
  honest: ["It's a wand, ok? Experimental Wand", 'actual_wand_honest', 15, 1, 2, 1,
    3, 3, 10, 2, 500, '1200 - 1500', ['FUNKY_SPELL']],
  saha: ['Saha Experimental Wand', 'chainsaw', 8, 1, 1, 1,
    1, 1, 30, 4, '200 - 300', '800 - 900', ['RECOIL_DAMPER', 'BLOODLUST', 'CHAINSAW']],
  swift: ['Wand of Swiftness', 'good_01', 15, -0.5, 19, 1,
    '0.0 - 0.08', -20, 0, 1.25, '600 - 700', '800 - 1000', [], ['UNIDENTIFIED']],
  destruction: ['Wand of Destruction', 'good_02', 15, -0.5, 25, 1,
    -2280, '0.33 - 0.83', 0, 1.33, 800, '1100 - 1500', ['NUKE'], ['ROCKET_TIER_3']],
  multiple: ['Wand of Multitudes', 'good_03', 15, -0.5, 26, 26,
    '0.4 - 0.63', '0.08 - 0.17', '3 - 8', 1.5, '300 - 500', '1200 - 1500', [], Array<string>(8).fill('UNIDENTIFIED')],
  kantele: ['Kantele', 'kantele', 10, -0.5, 20, 1, 1, 2, -2, 1, 30, 2],
  huilu: ['Huilu', 'flute', 10, -0.5, 20, 1, 1, 2, -2, 1, 30, 2],
} satisfies Record<string, Wand>;

function wand(spec: Wand, biome: string, x: number, y: number): POI {
  const [name, sprite, tx, ty, deck, actions, reload, wait, spread, speed, charge, mana, casts, cards] = spec;
  return { type: 'wand', item: 'wand', biome, x, y, name, sprite: 'custom/' + sprite,
    tip: { x: tx, y: ty }, grip: { x: 0, y: 0 }, deck_capacity: deck, actions_per_round: actions, reload_time: reload,
    shuffle_deck_when_empty: 0, fire_rate_wait: wait, spread_degrees: spread,
    speed_multiplier: speed, mana_charge_speed: charge, mana_max: mana, is_rare: false,
    always_casts: casts?.slice() ?? [], cards: cards?.slice() ?? [] };
}

const colours = ['RED', 'ORANGE', 'YELLOW', 'GREEN', 'BLUE', 'PURPLE', 'RAINBOW', 'INVIS'];
const conditions = ['HALF', 'HP', 'PROJECTILE', 'ENEMY', 'ELSE', 'ELSE', 'END', 'END'];

function puzzle(seed: number, reforged: boolean): POI {
  // Both reference tables pass the seed as the nested wand's X and the
  // planned X as Y. The clickable puzzle has its own independent position.
  const items = [wand(reforged ? fixed.conditional : fixed.colour, 'lake', seed, reforged ? -12794 : -12444)];
  const ids = reforged ? conditions : colours;
  for (let i = 0; i < ids.length; i++) {
    items.push({ type: 'item', item: 'spell', spell: (reforged ? 'IF_' : 'COLOUR_') + ids[i], biome: 'lake',
      x: reforged ? -12834 + 14 * i : -12476 + 12 * i, y: (reforged ? 615 : 401) - i });
  }
  return { type: 'puzzle', materials: reforged ? 'reforged tablet' : 'tablet', items,
    x: reforged ? -12800 : -12456, y: reforged ? 610 : 392, biome: 'lake' };
}

function instrumentShop(tree: boolean, shift: number): POI {
  const biome = tree ? 'mountain_tree' : 'ocarina';
  const ids = tree ? ['A', 'D', 'DIS', 'E', 'G'] : ['A', 'B', 'C', 'D', 'E', 'F', 'GSHARP', 'A2'];
  const items = [];
  for (let i = 0; i < ids.length; i++) {
    const spell = (tree ? 'KANTELE_' : 'OCARINA_') + ids[i];
    const x = (tree ? -1663 : -10055 + shift) + 20 * i;
    items.push({ type: 'item', item: 'spell', spell, biome, x, y: tree ? -760 : -6466 },
      { type: 'item', item: 'spell', spell, biome, x, y: tree ? -740 : -6418 });
  }
  return { type: 'shop', biome, x: tree ? -1628 : -9987 + shift, y: tree ? -736 : -6400, items };
}

type Perks = Record<string, unknown>;
// A starting loadout carries a literal null biome.
export type StaticItem = POI | ReturnType<typeof rollStartingLoadout>;
export type GenerateWand = (seed: number, ng: number, x: number, y: number, name: string, perks?: Perks) => POI;
export type DailyPotion = (seed: number, mode: string) => POI;

export function appendStaticItems(pois: StaticItem[], seed: number, ng: number, shift: number, plane: number,
  mode: string, daily: boolean, perks: Perks, full: boolean, generate: GenerateWand,
  dailyPotion: DailyPotion, settings: SceneOptions & { scanDate?: SceneOptions['date'] }) {
  const regular = ng === 0 && mode !== 'nightmare';
  const center = shift === 0 && plane === 0;
  if (center && regular) {
    pois.push(
      { type: 'item', item: 'paha_silma', x: -2434, y: -204, biome: 'winter' },
      { type: 'item', item: 'spell', spell: 'RAINBOW_TRAIL', x: -14001, y: -2851, biome: 'lake' },
      puzzle(seed, false), puzzle(seed, true),
      { type: 'item', item: 'gourd', x: full ? -16185 : -16128, y: full ? -6266 : -6400, biome: 'gourd_room' },
      { type: 'item', item: 'treasure', x: 9472, y: 4347, biome: 'hills' },
    );
  }
  if (center && ng === 0) pois.push(wand(fixed.kantele, 'mountain_tree', -1633, -783), instrumentShop(true, 0));
  if (plane === 0) {
    if (regular) {
      pois.push(wand(fixed.honest, 'gun_room', 16120 + shift, 9996), wand(fixed.saha, 'meatroom', 6912 + shift, 8448),
        wand(fixed.swift, 'solid_wall_tower_10', 9884 + shift, 4360),
        wand(fixed.destruction, 'solid_wall_tower_10', 9984 + shift, 4360),
        wand(fixed.multiple, 'solid_wall_tower_10', 10084 + shift, 4360));
    }
    pois.push(wand(fixed.huilu, 'ocarina', -9985 + shift, -6472), instrumentShop(false, shift));
  }
  if (center) {
    if (mode !== 'nightmare') pois.push({ type: 'tiny', items: [
      generate(seed, ng, 14925, 16454, 'wand_unshuffle_06', perks),
      generate(seed, ng, 14957, 16454, 'wand_unshuffle_10', perks),
    ], x: 14941, y: 16454, biome: 'meat' });
    const random = new NollaPrng(0);
    for (const [x, y] of [[-1049, -479], [-1134, -1023], [-1144, -1022]]) {
      random.SetRandomSeed(seed + ng, x, y);
      pois.push({ type: 'item', item: random.Next() * 0.42 >= 0.4 ? 'egg_purple' : 'egg_worm',
        x: x + 2, y: y + 2, biome: 'mountain_tree' });
    }
  }
  if (ng !== 0) return;
  // Native bakes retain the generator calendar. A regular scan captures
  // local time once, while independent callers still default to local time.
  pois.push(rollStartingLoadout(seed, daily, mode, dailyPotion, daily ? settings.date : settings.scanDate));
  if (mode === 'nightmare' && plane === 0) {
    for (const x of [703, 747, 791]) {
      const item = generate(seed, 0, x, -94, 'wand_level_02');
      item.biome = 'mountain_hall';
      pois.push(item);
    }
  }
}
