import { GUN_NAMES, GUN_PROBS, WAND_SHAPES, WAND_TYPES, PREMADE_WANDS } from 'noita-telescope/wand_config.js';
import { unlockedSpells } from 'noita-telescope/unlocks.js';
import { appSettings } from 'noita-telescope/settings.js';
import { wandRuntime } from './generate';
import { standaloneGun } from './guns';
export { getWandType, checkWandAltar } from './generate';
export { checkPotionAltar, createPowderPouch, spawnJar } from './potions';

const tables = { GUN_NAMES, GUN_PROBS, WAND_SHAPES, WAND_TYPES, PREMADE_WANDS };
export const generateGunStandalone = (state: number, name: string) => standaloneGun(tables, state, name);
export const {
  GetRandomActionWithType, GetRandomAction, generateShopItem, MakeRandomSpell, MakeRandomUtilitySpell,
  generateUtilityBox, generateGun, createWand, generateWand, spawnWand,
  spawnWandAltar, spawnSpecialWand, generateNightmareWand,
  createPotion, spawnItem, spawnPotionAltar,
} = wandRuntime(tables, {
  full: false, enabled: () => unlockedSpells, settings: appSettings,
});
