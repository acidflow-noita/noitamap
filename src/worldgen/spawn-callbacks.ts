/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import type { POI } from '../telescope/telescope-adapter';
import type { BiomeLayout } from './biome-layout';
import { createEnemyCallbacks, enemyLists, singleEnemy, type EnemyRules } from './enemy-callbacks';
import { NollaPrng } from './nolla';

type MapData = Omit<BiomeLayout, 'orbs'>;
type Perks = Record<string, unknown>;
type Point = { x: number; y: number };
type Result = POI | null;
type AltarCheck = (seed: number, ng: number, x: number, y: number, biome: string) => string | boolean | null;
interface Rules extends EnemyRules {
  settings: EnemyRules['settings'] & { blockEdgeSpawns: boolean; excludeEdgeCases: boolean };
  callbacks: Record<string, readonly { color: number; funcName: string; active?: boolean }[]>;
  targetAt(map: MapData, x: number, y: number, plus: boolean, mode: string):
    { biome: string | null; origBiome: string | null };
  backgrounds?: ReadonlySet<string>;
  background?(biome: string, fn: string, seed: number, x: number, y: number): Result;
  scenes: Record<string, Record<string, unknown>>;
  offsets?: Record<string, Record<string, readonly [number, number]>>;
  load(map: MapData, biome: string, name: string, seed: number, ng: number, x: number, y: number,
    skip: boolean, bounds: boolean, mode: string): Result;
  roll(map: MapData, biome: string, list: unknown, seed: number, ng: number, x: number, y: number,
    skip: boolean, mode: string): Result;
  small: readonly string[];
  wandOffset: Record<string, Point>;
  potionOffset: Record<string, Point>;
  checkWand: AltarCheck;
  checkPotion: AltarCheck;
  box(seed: number, ng: number, x: number, y: number, perks: Perks, mode: string): Result;
  shop(seed: number, ng: number, x: number, y: number, tier: number | undefined, offset: number): Result;
  special(seed: number, ng: number, x: number, y: number, name: string): POI;
  wand(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks): Result;
  chest(seed: number, ng: number, x: number, y: number, tower: boolean, perks: Perks, mode: string): POI;
  potion(seed: number, ng: number, x: number, y: number, type: string, mode: string): Result;
  item(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks, mode: string): Result;
  heart(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks, mode?: string): Result;
  jar(x: number, y: number): Result;
  dragon(seed: number, ng: number, biome: string, x: number, y: number, perks: Perks): POI;
}

export const skyTemples = new Set(['biome_watchtower', 'biome_barren', 'biome_potion_mimics',
  'biome_darkness', 'biome_boss_sky']);
const shopTiers = new Map(Object.entries({ coalmine: 1, coalmine_alt: 1, excavationsite: 2,
  snowcave: 3, meat: 3, the_end: 10, the_sky: 10 }));
for (let i = 1; i <= 9; i++) shopTiers.set('solid_wall_tower_' + i, 6);

// A scene list, then its placement offset. Named scenes bypass list rolls.
type Slots = Record<string, [string, number, number]>;
const coalPits: Slots = {
  load_puzzleroom: ['g_puzzleroom', 0, 0], load_gunpowderpool_01: ['g_gunpowderpool_01', 0, 0],
  load_gunpowderpool_02: ['g_gunpowderpool_02', 0, 0], load_gunpowderpool_03: ['g_gunpowderpool_03', -3, 3],
  load_gunpowderpool_04: ['g_gunpowderpool_04', 0, 0],
};
const depths: Slots = {
  load_puzzle_capsule: ['g_puzzle_capsule', 0, 0], load_puzzle_capsule_b: ['g_puzzle_capsule_b', -50, -230],
  load_acidtank_right: ['g_acidtank_right', -12, -12], load_acidtank_left: ['g_acidtank_left', -252, -12],
};
const hiisi: Slots = {
  load_chamfer_top_r: ['chamfer_top_r', -10, 0], load_chamfer_top_l: ['chamfer_top_l', -1, 0],
  load_chamfer_bottom_r: ['chamfer_bottom_r', -10, -20], load_chamfer_bottom_l: ['chamfer_bottom_l', -1, -20],
  load_chamfer_inner_top_r: ['chamfer_inner_top_r', -10, 0], load_chamfer_inner_top_l: ['chamfer_inner_top_l', 0, 0],
  load_chamfer_inner_bottom_r: ['chamfer_inner_bottom_r', -10, -20],
  load_chamfer_inner_bottom_l: ['chamfer_inner_bottom_l', 0, -20],
  load_pillar_filler: ['pillar_filler_01', 0, 0], load_pillar_filler_tall: ['pillar_filler_tall_01', 0, 0],
  load_pod_large: ['g_pods_large', 0, -50], load_pod_small_l: ['g_pods_small_l', -30, -40],
  load_pod_small_r: ['g_pods_small_r', -10, -40],
};
const vault: Slots = {
  load_pixel_scene_wide: ['g_pixel_scene_wide', 0, 0], load_pixel_scene_tall: ['g_pixel_scene_tall', 0, 0],
  spawn_stains: ['g_stains', -10, 0], spawn_stains_ceiling: ['g_stains_ceiling', -20, -10],
};
const pipes: Slots = {};
for (const suffix of ['hor', 'ver', 'turn_right', 'turn_left', 'cross', 'big_hor', 'big_ver', 'big_turn_right', 'big_turn_left']) {
  pipes['spawn_pipes_' + suffix] = ['g_pipes_' + suffix, 0, 0];
}
pipes.load_catwalk = ['g_catwalks', 0, -20];
const temple: Slots = { load_beam: ['g_beam', 0, -65], load_cavein: ['g_cavein', -60, -10] };
const vaultScenes = { ...vault, ...pipes };
const scenesByBiome = new Map<string, Slots>(Object.entries({
  excavationsite: coalPits, snowcave: depths, snowcastle: hiisi, vault: vaultScenes, vault_frozen: vaultScenes,
  crypt: temple, wizardcave: temple, liquidcave: { load_pixel_scene: ['g_pixel_scene_01', -5, -3] },
}));
const commonScenes = new Map(Object.entries({
  load_pixel_scene: 'g_pixel_scene_01', load_pixel_scene_alt: 'g_pixel_scene_01_alt',
  load_pixel_scene2: 'g_pixel_scene_02', load_pixel_scene3: 'g_pixel_scene_03', load_pixel_scene4: 'g_pixel_scene_04',
  load_pixel_scene4_alt: 'g_pixel_scene_04_alt', load_pixel_scene5: 'g_pixel_scene_05',
  load_pixel_scene5b: 'g_pixel_scene_05b', load_pixel_scene5_alt: 'g_pixel_scene_05_alt',
}));

// The scanner also uses this order when it builds its callback filters.
const placementNames = [
  'spawn_potions', 'spawn_wands', 'spawn_shopitem', 'spawn_small_enemies', 'spawn_big_enemies',
  'load_pixel_scene', 'load_oiltank', 'load_oiltank_alt', 'spawn_trapwand', 'spawn_bbqbox',
  'spawn_swing_puzzle_target', 'spawn_oiltank_puzzle', 'spawn_receptacle_oil', 'spawn_potion', 'spawn_props3',
  ...Object.keys(coalPits), 'spawn_meditation_cube', 'spawn_receptacle', ...Object.keys(depths),
  'spawn_buried_eye_teleporter', 'load_pixel_scene2', 'spawn_brimstone', 'spawn_vasta_or_vihta',
  ...Object.keys(hiisi), 'spawn_chef', 'spawn_dragonspot', ...Object.keys(vault), 'spawn_laser_trap',
  'spawn_lab_puzzle', ...Object.keys(pipes), ...Object.keys(temple), 'spawn_lasergun', 'spawn_heart',
  'spawn_potion_altar', 'spawn_specialshop', 'spawn_potion_mimic', 'spawn_potion_beer', 'spawn_potion_milk',
  ...enemyLists.keys(), 'spawn_wand_altar', 'spawn_items', 'spawn_wand', 'spawn_chest', 'load_altar',
  'spawn_treasure', 'spawn_music_machine', ...commonScenes.keys(),
];

const fluids = ['water', 'blood', 'alcohol', 'radioactive_liquid', 'water_salt', 'slime'];
const tank = [...fluids, ...fluids, 'magic_liquid_berserk', 'magic_liquid_charm', 'oil'];
const left = ['polymorphine, chaotic polymorphine', 'teleportatium, unstable teleportatium',
  'pheromone, healthium, lively concoction', 'berserkium'];
const right = ['ambrosia', 'worm blood, worm pheromone', 'invisiblium', 'acceleratium, levitatium, hastium'];

function lab(r: Rules, seed: number, ng: number, x: number, y: number): POI {
  const random = new NollaPrng(0);
  random.SetRandomSeed(seed + ng, x, y);
  const materials = [left[random.Random(1, 4) - 1], right[random.Random(1, 4) - 1]], items = [];
  for (const anchor of [x - 10, x + 11]) {
    const name = random.ProceduralRandom(seed + ng, anchor, y) > 0.3 ? 'arpaluu' : 'varpuluuta';
    items.push(r.special(seed, ng, anchor + 70, y + 10, name),
      { type: 'item', item: 'vault_puzzle_' + name, x: anchor + 70, y: y + 10, ignore: true });
  }
  return { type: 'vault_puzzle', materials, items, x: x + 70, y: y + 10 };
}

function receptacle(r: Rules, seed: number, ng: number, x: number, y: number, materials: string,
  name: string, dx: number, dy: number): POI {
  const items = [r.special(seed, ng, x + dx, y + dy, name)];
  if (materials === 'oil') items.push({ type: 'item', item: 'potion_empty', x: x + 72, y: y - 17 });
  items.push({ type: 'item', item: materials + '_receptacle_puzzle', x, y, ignore: true });
  return { type: 'puzzle', materials, items, x: x + dx, y: y + dy };
}

function item(name: string, x: number, y: number): POI {
  return { type: 'item', item: name, x, y };
}

function edge(value: number) {
  return ((value % 512) + 512) % 512 >= 507;
}

export function createSpawnCallbacks(r: Rules) {
  const { group, spawnWithRandomOffset } = createEnemyCallbacks(r);
  const placementFunctions = new Set(placementNames);
  const backgroundFunctions = r.backgrounds ?? new Set<string>();

  function getSpawnFunctionIndex(biome: string, color: number) {
    const rows = r.callbacks[biome];
    if (rows) for (let i = 0; i < rows.length; i++) if (rows[i].color === color) return i;
    return null;
  }

  function spawnSwitch(map: MapData, biome: string, index: number, seed: number, ng: number, x: number, y: number,
    skip = true, perks: Perks = {}, mode = 'normal', trusted = false, openPath?: boolean): Result | undefined {
    if (!trusted) {
      if (r.settings.blockEdgeSpawns && (edge(x) || edge(y))) return null;
      const target = r.targetAt(map, x, y, ng > 0, mode);
      if (r.settings.excludeEdgeCases && target.biome !== target.origBiome) return null;
      if (!target.biome) return;
      biome = target.biome;
    }
    const row = r.callbacks[biome]?.[index], fn = row?.funcName;
    if (!fn) return;
    const world = seed + ng;
    if (r.background && backgroundFunctions.has(fn)) {
      const sprite = r.background(biome, fn, world, x, y);
      if (sprite) return sprite;
    }
    if (row.active === false) return;
    const enemy = enemyLists.get(fn);
    if (enemy) return group(map, biome, fn, enemy, seed, ng, x, y, perks, mode, openPath);

    // These explicit lists and fixed scenes bypass the generic fork offsets.
    const slot = scenesByBiome.get(biome)?.[fn];
    if (biome === 'snowcastle' && (slot || fn === 'load_pixel_scene' || fn === 'load_pixel_scene2') &&
        (y > 6100 || x >= 125 && x <= 249 && y >= 5118 && y <= 5259)) return null;
    if (Array.isArray(slot)) {
      const [name, dx, dy] = slot;
      return name.startsWith('g_') ? r.roll(map, biome, r.scenes[biome][name], seed, ng, x + dx, y + dy, skip, mode)
        : r.load(map, biome, name, seed, ng, x + dx, y + dy, skip, true, mode);
    }

    if (biome === 'coalmine') {
      switch (fn) {
        case 'load_pixel_scene':
        case 'load_oiltank':
        case 'load_oiltank_alt': {
          let name = 'g_oiltank_alt';
          if (fn !== 'load_oiltank_alt') {
            const high = new NollaPrng(0).ProceduralRandomi(world, x, y, 1, 100) > 50;
            name = high === (fn === 'load_pixel_scene') ? 'g_oiltank' : 'g_pixel_scene_01';
          }
          return r.roll(map, biome, r.scenes[biome][name], seed, ng, x, y, skip, mode);
        }
        case 'spawn_trapwand': {
          const pick = new NollaPrng(0).ProceduralRandomi(world, x, y, 1, 10);
          return r.generate(seed, ng, x, y, pick === 10 ? 'wand_level_01' : 'premade_' + pick, perks);
        }
        case 'spawn_bbqbox':
          return new NollaPrng(0).ProceduralRandomi(world, x, y, 1, 100) <= 99 ?
            r.heart(seed, ng, x + 10, y + 10, biome, perks) : r.jar(x, y);
        case 'spawn_swing_puzzle_target':
        case 'spawn_oiltank_puzzle': {
          const oil = fn === 'spawn_oiltank_puzzle', px = oil ? x : x - 75, py = y - (oil ? 25 : 70);
          const materials = oil ? tank[new NollaPrng(0).ProceduralRandomi(world, x, y, 1, tank.length) - 1] : 'electricity';
          return { type: 'puzzle', materials, items: r.chest(seed, ng, px, py, false, perks, mode).items, x: px, y: py };
        }
        case 'spawn_receptacle_oil': return receptacle(r, seed, ng, x, y, 'oil', 'ruusu', 72, -22);
        case 'spawn_potion':
        case 'spawn_props3':
          return new NollaPrng(0).ProceduralRandom(world, x, y) * 0.4 > 0.1 ?
            r.potion(seed, ng, x + 5, y, 'normal', mode) : null;
      }
    } else if (biome === 'excavationsite') {
      if (fn === 'spawn_meditation_cube' && mode !== 'nightmare' &&
          new NollaPrng(0).ProceduralRandomi(world, x, y, 1, 100) > 96) {
        return r.load(map, biome, 'meditation_cube_visual', seed, ng, x - 20, y - 29, skip, false, mode);
      }
      if (fn === 'spawn_receptacle') return receptacle(r, seed, ng, x, y, 'steam', 'kiekurakeppi', 0, -25);
    } else if (biome === 'snowcave') {
      if (fn === 'spawn_receptacle') return receptacle(r, seed, ng, x, y, 'water', 'valtikka', 0, -85);
      if (fn === 'spawn_buried_eye_teleporter') return item('buried_eye_teleporter', x, y);
    } else if (biome === 'snowcastle') {
      if (fn === 'spawn_brimstone') return item('kiuaskivi', x, y);
      if (fn === 'spawn_vasta_or_vihta') return r.special(seed, ng, x, y, x > 190 ? 'vasta' : 'vihta');
      if (fn === 'spawn_chef') return singleEnemy('chef', x, y);
      if (fn === 'spawn_potion' || fn === 'spawn_props3') {
        const chance = new NollaPrng(0).ProceduralRandom(world, x, y) * 1.325;
        if (chance > 1.3) return r.potion(seed, ng, x + 5, y, 'normal', mode);
        return chance > 1.2 ? { type: 'item', item: 'potion', material: 'alcohol', x: x + 5, y } : null;
      }
    } else if (biome === 'rainforest' || biome === 'rainforest_open') {
      if (fn === 'spawn_dragonspot') return r.dragon(seed, ng, biome, x, y, perks);
    } else if (biome === 'vault' || biome === 'vault_frozen') {
      if (fn === 'spawn_lab_puzzle') return lab(r, seed, ng, x, y);
      if (fn === 'spawn_laser_trap') return r.load(map, biome, 'hole', seed, ng, x, y, skip, true, mode);
    } else if (biome === 'liquidcave') {
      if (fn === 'spawn_lasergun') return singleEnemy('lasergun', x, y);
    } else if (biome === 'the_end' || biome === 'the_sky') {
      if (fn === 'spawn_heart' || fn === 'spawn_potions' || fn === 'spawn_wands' || fn === 'spawn_potion_altar') return null;
      if (fn === 'spawn_shopitem' && new NollaPrng(0).ProceduralRandomi(world, x, y, 1, 50) !== 1) return null;
      if (fn === 'spawn_specialshop') return r.shop(seed, ng, x, y, 10, 0);
    } else if (biome === 'winter_caves') {
      if (fn === 'spawn_potions' || fn === 'spawn_wands' || fn === 'spawn_shopitem') return null;
    } else if (biome === 'wandcave' || skyTemples.has(biome)) {
      if (fn === 'spawn_potions' || fn === 'spawn_wands') return null;
      if (biome !== 'wandcave') {
        if (fn === 'spawn_potion_mimic') return x < 16000 && x > -16000 ? item('mimic_potion', x, y) : null;
        if (fn === 'spawn_potion_beer' || fn === 'spawn_potion_milk') {
          return { type: 'item', item: 'potion', material: fn === 'spawn_potion_beer' ? 'beer' : 'milk', x, y: y - 5 };
        }
      }
    }

    switch (fn) {
      case 'spawn_shopitem': return r.shop(seed, ng, x, y, shopTiers.get(biome), 0);
      case 'spawn_items':
      case 'spawn_wand_altar':
      case 'spawn_potion_altar': {
        const wand = fn !== 'spawn_potion_altar';
        const check = (wand ? r.checkWand : r.checkPotion)(seed, ng, x, y, biome);
        if (!check) return null;
        if (wand && check === 'utility_box') return r.box(seed, ng, x, y, perks, mode);
        const offset = (wand ? r.wandOffset : r.potionOffset)[biome];
        const px = x + (offset?.x ?? (wand ? -10 : -5)), py = y + (offset?.y ?? (wand ? -17 : -15));
        const name = (wand ? 'wand_altar' : 'potion_altar') + (r.small.includes(biome) ? '_vault' : '');
        return r.load(map, biome, name, seed, ng, px, py, skip, false, mode);
      }
      case 'spawn_wand':
      case 'spawn_wands': return r.wand(seed, ng, x, y, biome, perks);
      case 'spawn_potion':
      case 'spawn_potions': return r.item(seed, ng, x, y, biome, perks, mode);
      case 'spawn_heart': return r.heart(seed, ng, x, y, biome, perks, mode);
      case 'spawn_chest': return r.chest(seed, ng, x, y, biome.includes('tower'), perks, mode);
      case 'load_altar': return r.load(map, biome, 'trailer_altar', seed, ng, x - 92, y - 96, skip, true, mode);
      case 'spawn_treasure': return item('treasure', x, y);
      case 'spawn_music_machine': return item('music_machine', x, y);
    }
    const list = commonScenes.get(fn);
    if (!list || !r.scenes[biome]?.[list]) return null;
    const delta = r.offsets?.[biome]?.[list];
    return r.roll(map, biome, r.scenes[biome][list], seed, ng, x + (delta?.[0] ?? 0), y + (delta?.[1] ?? 0), skip, mode);
  }

  return { placementFunctions, backgroundFunctions, spawnSwitch, getSpawnFunctionIndex, spawnWithRandomOffset };
}
