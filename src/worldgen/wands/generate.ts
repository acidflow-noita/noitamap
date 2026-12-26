/*! Adapted from noita-telescope, copyright (c) 2026 Lymm, MIT. See LICENSE.txt. */
import { NollaPrng } from '../nolla';
import { ALTAR_SPAWN_DATA, WAND_SPAWN_DATA } from './altars.js';
import { roundRoll, spellRolls, type SpellState, type Perks } from './actions';
import { carriesNightmareWand } from './groups';
import { gunRolls, type Tables, type WandDefinition } from './guns';
import { potionRolls, type Settings } from './potions';

type Altar = {
  x: number; y: number; xoff: number; yoff: number;
  gx?: number; gy?: number; tx?: number; ty?: number; r0?: number; rl?: number; rg?: number; ru?: number;
};
const altars: Record<string, Altar> = ALTAR_SPAWN_DATA;
const tiers: Record<string, { types: string[]; weights: number[] }> = WAND_SPAWN_DATA;

export function getWandType(seed: number, ng: number, x: number, y: number, biome: string) {
  const table = tiers[biome];
  if (!table) return null;
  let total = 0;
  for (const weight of table.weights) total += weight;
  let roll = new NollaPrng(0).ProceduralRandom(seed + ng, x - 5, y) * total;
  for (let i = 0; i < table.weights.length; i++) {
    if (roll <= table.weights[i]) return table.types[i];
    roll -= table.weights[i];
  }
  return null;
}

function altar(seed: number, ng: number, x: number, y: number, biome: string) {
  const rule = altars[biome];
  if (!rule) return null;
  if (rule.gx !== undefined && rule.gy !== undefined) { x += rule.gx; y += rule.gy; }
  const rng = new NollaPrng(0);
  const r0 = rule.r0 === undefined ? 1 : rng.ProceduralRandom(seed + ng, x, y);
  if (rule.r0 !== undefined && r0 < rule.r0) return null;
  const second = rule.tx !== undefined && rule.ty !== undefined;
  const r = rng.ProceduralRandom(seed + ng, x + (second ? rule.tx! : rule.xoff), y + (second ? rule.ty! : rule.yoff));
  if (rule.rl !== undefined && r < rule.rl) return null;
  const box = rule.rg !== undefined && r >= rule.rg;
  if (box && (rule.ru === undefined || r >= rule.ru)) return null;
  return { rule, x, y, r0, r, box };
}
export function checkWandAltar(seed: number, ng: number, x: number, y: number, biome: string) {
  const site = altar(seed, ng, x, y, biome);
  return !site ? null : site.box ? 'utility_box' : true;
}

const basic = ['LIGHT_BULLET', 'RUBBER_BALL', 'ARROW', 'DISC_BULLET', 'BOUNCY_ORB', 'BULLET', 'AIR_BULLET',
  'SLIMEBALL', 'BUBBLESHOT', 'SPITTER', 'LIGHT_BULLET_TRIGGER', 'DISC_BULLET_BIG', 'TENTACLE_PORTAL', 'BLACK_HOLE_BIG'];
const explosives = ['GRENADE', 'BOMB', 'ROCKET', 'DYNAMITE', 'FIREBALL', 'ACIDSHOT', 'GLITTER_BOMB', 'MINE'];
const utility = ['CLOUD_WATER', 'X_RAY', 'FREEZE_FIELD', 'BLACK_HOLE', 'TORCH', 'SHIELD_FIELD',
  'ELECTROCUTION_FIELD', 'DIGGER', 'TORCH_ELECTRIC', 'POWERDIGGER', 'SOILBALL', 'LUMINOUS_DRILL', 'CHAINSAW'];
const basicOdds = [85, 70, 40, 20, 10, 10], explosiveOdds = [75, 50, 40, 30, 30], utilityOdds = [75, 50, 50, 50, 50, 50, 50];

function premade(tables: Tables, seed: number, ng: number, x: number, y: number, name: string) {
  const index = Number.parseInt(name.split('_')[1], 10) - 1;
  const ref = tables.PREMADE_WANDS[index % tables.PREMADE_WANDS.length];
  const rng = new NollaPrng(0);
  rng.SetRandomSeed(seed + ng, x, y);
  function eligible(base: number, odds: number[]) {
    let count = base;
    for (const chance of odds) {
      if (rng.Random(1, 100) > chance) break;
      count++;
    }
    return count;
  }
  const power = ref.reload_time + ref.fire_rate_wait + ref.spread_degrees + rng.Random(-10, 20);
  let count = rng.Random(1, 5);
  let pool = basic, size = eligible(8, basicOdds);
  if (size >= 11) count = 1;
  if (power > 50) {
    pool = explosives;
    size = eligible(3, explosiveOdds);
    count = 1;
  }
  if (rng.Random(0, 100) < 30) {
    pool = utility;
    size = eligible(6, utilityOdds);
    count = 1;
  }
  const cards = new Array<string>(Math.min(count, ref.deck_capacity)).fill(pool[rng.Random(0, size - 1)]);
  return { ...ref, grip: { ...ref.grip }, tip: { ...ref.tip }, cards, is_rare: 0, wand_type: name, force_unshuffle: 0 };
}

type Special = [tier: string, name: string, sprite: string, reach: number, cast?: string];
const specials: Record<string, Special> = {
  ruusu: ['wand_level_02', 'Ruusu', 'plant_01', 16],
  kiekurakeppi: ['wand_unshuffle_02', 'Kiekurakeppi', 'wood_01', 14, 'KNOCKBACK'],
  valtikka: ['wand_level_03', 'Valtikka', 'scepter_01', 16, 'PIERCING_SHOT'],
  vasta: ['wand_level_03_better', 'Vasta', 'vasta', 18, 'HITFX_CRITICAL_WATER'],
  vihta: ['wand_level_03_better', 'Vihta', 'vihta', 17, 'HITFX_EXPLOSION_ALCOHOL'],
  arpaluu: ['wand_unshuffle_05', 'Arpaluu', 'skull_01', 21, 'EXPLOSION_REMOVE'],
  varpuluuta: ['wand_level_05_better', 'Varpuluuta', 'plant_02', 22],
};

export function wandRuntime(tables: Tables, state: Omit<SpellState, 'potion'> & { settings: Settings }) {
  const potions = potionRolls(state.settings, state.enabled);
  const actions = spellRolls({ ...state, potion: potions.createPotion });
  const guns = gunRolls(tables, actions.GetRandomActionWithType);
  const definitions: Record<string, WandDefinition> = tables.WAND_TYPES;

  function place(seed: number, ng: number, x: number, y: number, rule: WandDefinition, noShuffle = false) {
    const gun = guns.generateGun(seed, ng, rule.type, rule.cost, rule.level, rule.force_unshuffle, x, y, noShuffle);
    return Object.assign(gun, { type: 'wand', item: 'wand' });
  }
  function createWand(seed: number, ng: number, x: number, y: number, rule: WandDefinition, offset: boolean, noShuffle = false) {
    return place(seed, ng, Math.floor(x) + (offset ? 510 : 0), Math.floor(y) + (offset ? 683 : 0), rule, noShuffle);
  }
  function generateWand(seed: number, ng: number, x: number, y: number, type: string, perks: Perks = {}) {
    if (type.includes('premade')) {
      return Object.assign(premade(tables, seed, ng, x, y, type), { x, y, type: 'wand', item: 'wand' });
    }
    return place(seed, ng, x, y, definitions[type], perks.noMoreShuffle);
  }
  function spawnWand(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks = {}) {
    const left = Math.floor(x), top = Math.floor(y);
    const type = getWandType(seed, ng, left, top, biome);
    return type ? generateWand(seed, ng, left, top + 5, type, perks) : null;
  }
  function spawnWandAltar(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks = {}, mode = 'normal') {
    const site = altar(seed, ng, x, y, biome);
    if (!site) return null;
    if (site.box) return actions.generateUtilityBox(seed, ng, site.x, site.y, perks, mode);
    const wand = spawnWand(seed, ng, site.x + site.rule.x, site.y + site.rule.y, biome, perks);
    if (wand && state.settings.debugRngInfo) Object.assign(wand, { r: site.r, r0: site.r0 });
    return wand;
  }
  function spawnSpecialWand(seed: number, ng: number, x: number, y: number, name: string) {
    const spec = Object.hasOwn(specials, name) ? specials[name] : undefined;
    const wand = place(seed, ng, Math.floor(x), Math.floor(y), definitions[spec?.[0] ?? 'wand_level_01']);
    if (spec) {
      const [tier, title, sprite, reach, cast] = spec;
      wand.name = tier.endsWith('better') ? wand.name!.slice(0, -5) + ' ' + title : title;
      wand.sprite = 'custom/' + sprite;
      if (cast) wand.always_casts!.push(cast);
      wand.grip = { x: 0, y: 0 };
      wand.tip = { x: reach, y: 0 };
    }
    return Object.assign(wand, { r: 0 });
  }
  function generateNightmareWand(seed: number, ng: number, x: number, y: number, entity: string, perks: Perks = {}) {
    if (!carriesNightmareWand(entity)) return null;
    x = roundRoll(x);
    y = roundRoll(y);
    const rng = new NollaPrng(0);
    rng.SetRandomSeed(seed + ng, x, y);
    const depth = Math.floor(y / 2048);
    const tier = depth >= 8 ? '10' : '0' + Math.min(6, Math.max(2, depth));
    const family = rng.Random(1, 100) < 50 ? 'wand_level_' : 'wand_unshuffle_';
    return generateWand(seed, ng, x, y, family + tier, perks);
  }
  return { ...actions, ...guns, ...potions, createWand, generateWand, spawnWand, spawnWandAltar, spawnSpecialWand, generateNightmareWand };
}
