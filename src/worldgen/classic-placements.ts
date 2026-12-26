import { createSpawnScanner } from './spawn-scanner';
import { createStaticPlacements } from './static-placements';
import { createSpawnCallbacks } from './spawn-callbacks';
import { createRoomPlacements } from './room-placements';
import { createChestPlacements } from './chest-placements';
import { appSettings } from 'noita-telescope/settings.js';
import {
  GENERATOR_CONFIG, BIOME_COLOR_TO_NAME, HOLY_MOUNTAIN_BASIN_COLORS,
} from 'noita-telescope/generator_config.js';
import { BIOME_SPAWN_FUNCTION_MAP } from 'noita-telescope/spawn_function_config.js';
import { BIOME_ENEMY_MAP, TOWER_ENEMIES } from 'noita-telescope/enemy_config.js';
import {
  getBiomeAtWorldCoordinates, getResolvedBiome, isDuplicateObject, roundHalfOfEven, roundRNGPos,
} from 'noita-telescope/utils.js';
import {
  PIXEL_SCENE_SPAWN_DATA, loadPixelScene, loadRandomPixelScene,
} from 'noita-telescope/pixel_scene_generation.js';
import { PIXEL_SCENE_BIOME_MAP } from 'noita-telescope/pixel_scene_config.js';
import {
  BIOMES_WITH_SMALL_ALTARS, BIOME_WAND_ALTAR_OFFSET_MAP, BIOME_POTION_ALTAR_OFFSET_MAP,
} from 'noita-telescope/spawn_config.js';
import {
  createWand, generateWand, generateNightmareWand, spawnSpecialWand, spawnWand, spawnWandAltar, getWandType, checkWandAltar,
} from 'noita-telescope/wand_generation.js';
import { WAND_TYPES } from 'noita-telescope/wand_config.js';
import {
  createPotion, createPowderPouch, spawnItem, spawnJar, checkPotionAltar,
} from 'noita-telescope/potion_generation.js';
import { GetRandomAction, MakeRandomSpell, generateShopItem } from 'noita-telescope/spell_generator.js';
import { unlockedSpells } from 'noita-telescope/unlocks.js';
import { generateUtilityBox } from 'noita-telescope/utility_box_generation.js';

const { spawnChest, spawnHeart, generateHolyMountainShops } = createChestPlacements({
  full: false, settings: appSettings, types: WAND_TYPES, wand: createWand, shop: generateShopItem,
  potion: createPotion, pouch: createPowderPouch, spell: MakeRandomSpell,
  dieUnlocked: () => unlockedSpells[363], round: roundRNGPos, duplicate: isDuplicateObject,
});

const rooms = createRoomPlacements({
  generate: generateWand, altar: spawnWandAltar, wandType: getWandType, round: roundHalfOfEven,
  randomSpell: MakeRandomSpell, action: GetRandomAction,
});
export const { getPitBossDrops } = rooms;

const callbacks = createSpawnCallbacks({
  full: false, settings: appSettings, callbacks: BIOME_SPAWN_FUNCTION_MAP, targetAt: getBiomeAtWorldCoordinates,
  enemies: BIOME_ENEMY_MAP, towers: TOWER_ENEMIES, generate: generateWand, nightmare: generateNightmareWand,
  round: roundHalfOfEven, scenes: PIXEL_SCENE_BIOME_MAP, load: loadPixelScene, roll: loadRandomPixelScene,
  small: BIOMES_WITH_SMALL_ALTARS, wandOffset: BIOME_WAND_ALTAR_OFFSET_MAP, potionOffset: BIOME_POTION_ALTAR_OFFSET_MAP,
  checkWand: checkWandAltar, checkPotion: checkPotionAltar, box: generateUtilityBox, shop: generateShopItem,
  special: spawnSpecialWand, wand: spawnWand, chest: spawnChest, potion: createPotion, item: spawnItem,
  heart: spawnHeart, jar: spawnJar, dragon: rooms.getDragonDrops,
});

export const addStaticPixelScenes = createStaticPlacements({
  settings: appSettings, basins: HOLY_MOUNTAIN_BASIN_COLORS,
  generate: generateWand, load: loadPixelScene,
  dailyPotion: (seed, mode) => createPotion(seed, 0, 0, 0, 'normal', mode),
});

export const {
  scanSpawnFunctions, getSpecialPoIs, prescanSpawnFunctions, prescanWorkerRows, createWorkerScan, projectWorkerSpawns,
} = createSpawnScanner({
  full: false, config: GENERATOR_CONFIG, colors: BIOME_COLOR_TO_NAME, callbacks: BIOME_SPAWN_FUNCTION_MAP,
  enemies: BIOME_ENEMY_MAP, backgrounds: callbacks.backgroundFunctions, placements: callbacks.placementFunctions,
  settings: appSettings, targetAt: getBiomeAtWorldCoordinates, resolve: getResolvedBiome,
  duplicate: isDuplicateObject, spawn: callbacks.spawnSwitch,
  // The scene catalogue is replaced during worker setup and on retries.
  points: key => PIXEL_SCENE_SPAWN_DATA[key],
  temples: generateHolyMountainShops, ...rooms,
});
