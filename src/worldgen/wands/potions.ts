/*! Adapted from noita-telescope, copyright (c) 2026 Lymm, MIT. See LICENSE.txt. */
import { NollaPrng } from '../nolla';
import { ALTAR_SPAWN_DATA } from './altars.js';
import { stones, type Perks } from './actions';
import {
  POTION_LIQUIDS, POTION_SANDS, POTION_MATERIALS_MAGIC, POTION_MATERIALS_MAGIC_NIGHTMARE,
  POTION_MATERIALS_SECRET, POTION_MATERIALS_STANDARD, POWDER_MATERIALS_MAGIC, POWDER_MATERIALS_STANDARD,
} from './potion-materials';

export type Settings = { date?: { month: number; day: number } | null; rngInfo?: boolean; debugRngInfo?: boolean };
type Altar = { x: number; y: number; gx?: number; gy?: number; px?: number; py?: number; rp?: number };
const altars: Record<string, Altar> = ALTAR_SPAWN_DATA;
const pick = (choices: string[], rng: NollaPrng) => choices[rng.Random(0, choices.length - 1)];

function potionSite(seed: number, ng: number, x: number, y: number, biome: string) {
  const rng = new NollaPrng(0);
  const rule = altars[biome];
  if (!rule) return null;
  if (rule.gx !== undefined && rule.gy !== undefined) { x += rule.gx; y += rule.gy; }
  const r = rng.ProceduralRandom(seed + ng, x, y);
  return r < (rule.rp ?? 0.65) ? null : { r, x: x + (rule.px ?? 0), y: y + (rule.py ?? 0) };
}

export function checkPotionAltar(seed: number, ng: number, x: number, y: number, biome: string) {
  return potionSite(seed, ng, x, y, biome) ? true : null;
}
export function spawnJar(x: number, y: number) {
  return { type: 'item', item: 'jar', material: 'urine', x, y };
}
export function createPowderPouch(seed: number, ng: number, x: number, y: number) {
  const rng = new NollaPrng(0);
  rng.SetRandomSeed(seed + ng, x - 4.5, y - 5.5);
  const choices = rng.Random(0, 100) <= 75 ? POWDER_MATERIALS_MAGIC : POWDER_MATERIALS_STANDARD;
  return { type: 'item', item: 'pouch', material: pick(choices, rng), x, y };
}

function regular(rng: NollaPrng, date: Settings['date']) {
  // The seasonal roll replaces an already chosen material. Moving it ahead
  // of the rare-material cascade changes the stream.
  let material: string;
  if (rng.Random(0, 100) > 75) material = pick(POTION_MATERIALS_STANDARD, rng);
  else if (rng.Random(0, 100000) <= 50) material = 'magic_liquid_hp_regeneration';
  else if (rng.Random(200, 100000) <= 250) material = 'purifying_powder';
  else if (rng.Random(250, 100000) <= 500) material = 'magic_liquid_weakness';
  else material = pick(POTION_MATERIALS_MAGIC, rng);
  if (!date) return material;
  const { month, day } = date;
  if ((month === 4 && day === 30) || (month === 5 && day === 1)) {
    if (rng.Random(0, 100) <= 20) material = rng.Random(0, 5) <= 4 ? 'sima' : 'beer';
  } else if (month === 6 && day >= 19 && day <= 25) {
    if (rng.Random(0, 100) <= 9) material = rng.Random(0, 3) <= 2 ? 'juhannussima' : 'beer';
  } else if ((month === 3 && day >= 29) || (month === 4 && day <= 4)) {
    if (rng.Random(0, 100) <= 10) material = 'mammi';
  } else if (month === 2 && day === 14 && rng.Random(0, 100) <= 8) material = 'magic_liquid_charm';
  return material;
}

export function potionRolls(settings: Settings, enabled: () => boolean[]) {
  function createPotion(seed: number, ng: number, x: number, y: number, kind: string, mode = 'normal') {
    const rng = new NollaPrng(0);
    rng.SetRandomSeed(seed + ng, x - 4.5, y - 4);
    let material: string;
    if (kind === 'normal') {
      material = mode === 'nightmare'
        ? pick(rng.Random(1, 100) <= 50 ? POTION_MATERIALS_MAGIC_NIGHTMARE : POTION_MATERIALS_STANDARD, rng)
        : regular(rng, settings.date);
    } else if (kind === 'secret') material = pick(POTION_MATERIALS_SECRET, rng);
    else if (kind === 'random') material = pick(rng.Random(0, 100) <= 50 ? POTION_LIQUIDS : POTION_SANDS, rng);
    else return;
    return { type: 'item', item: 'potion', material, x, y };
  }

  function spawnItem(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks = {}, mode = 'normal') {
    const rng = new NollaPrng(0), cave = biome === 'liquidcave';
    if (!cave) {
      rng.SetRandomSeed(seed + ng, x, y);
      if (rng.Random(1, 1000) > 995 && y >= 1536) return { type: 'item', item: 'mimic_potion', x, y };
    }
    rng.SetRandomSeed(seed + ng, x + 425, y - 243);
    const roll = rng.Random(1, cave ? 86 : 91);
    if (roll <= (cave ? 49 : 65)) return createPotion(seed, ng, x, y - 2, 'normal', mode)!;
    let item: string;
    if (cave) {
      item = roll <= 52 ? 'egg_purple' : roll <= 55 ? 'egg_fire' : roll <= 58 ? 'egg_slime' :
        roll <= 64 ? 'egg_monster' : roll <= 70 ? 'kiuaskivi' : roll <= 76 ? 'ukkoskivi' :
        roll <= 82 ? 'kuu' : 'broken_wand';
    } else {
      if (roll <= 70) return createPowderPouch(seed, ng, x, y - 2);
      if (roll === 71) return enabled()[363]
        ? { type: 'item', item: perks.greedCurse ? 'greed_die' : 'chaos_die', x, y: y - 12 } : null;
      if (roll === 72) {
        rng.SetRandomSeed(seed, x + 2617.941, y - 1229.3581);
        return { type: 'item', item: 'runestone_' + pick(stones, rng), active: rng.Random(1, 10) === 2, x, y: y - 10 };
      }
      item = roll === 73 ? 'egg_purple' : roll <= 77 ? 'egg_slime' : roll <= 79 ? 'egg_monster' :
        roll <= 83 ? 'kiuaskivi' : roll <= 85 ? 'ukkoskivi' : roll <= 89 ? 'broken_wand' :
        perks.greedCurse ? 'greed_orb' : 'shiny_orb';
    }
    return { type: 'item', item, x, y: y - 2 };
  }

  function spawnPotionAltar(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks = {}, mode = 'normal') {
    const site = potionSite(seed, ng, x, y, biome);
    if (!site) return null;
    const item = spawnItem(seed, ng, site.x, site.y, biome, perks, mode);
    if (!item) return null;
    item.x = site.x;
    item.y = site.y;
    if (settings.rngInfo) Object.assign(item, { r: site.r });
    return item;
  }
  return { spawnItem, spawnPotionAltar, createPotion };
}
