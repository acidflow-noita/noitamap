import { createSpawnScanner } from './spawn-scanner';
import { createStaticPlacements } from './static-placements';
import { createSpawnCallbacks } from './spawn-callbacks';
import { createRoomPlacements } from './room-placements';
import { createChestPlacements } from './chest-placements';
import { backgroundFunctions, backgroundSprite } from './background-callbacks';
import { appSettings } from 'noita-telescope-full-pixels/settings.js';
import {
  GENERATOR_CONFIG, BIOME_COLOR_TO_NAME, HOLY_MOUNTAIN_BASIN_COLORS, SCENE_ONLY_COLORS,
} from 'noita-telescope-full-pixels/generator_config.js';
import { BIOME_SPAWN_FUNCTION_MAP } from 'noita-telescope-full-pixels/spawn_function_config.js';
import { BIOME_ENEMY_MAP, TOWER_ENEMIES } from 'noita-telescope-full-pixels/enemy_config.js';
import {
  getBiomeAtWorldCoordinates, getResolvedBiome, isDuplicateObject, roundHalfOfEven, roundRNGPos,
} from 'noita-telescope-full-pixels/utils.js';
import {
  PIXEL_SCENE_SPAWN_DATA, loadPixelScene, loadRandomPixelScene,
} from 'noita-telescope-full-pixels/pixel_scene_generation.js';
import { PIXEL_SCENE_BIOME_MAP, PIXEL_SCENE_LIST_OFFSETS } from 'noita-telescope-full-pixels/pixel_scene_config.js';
import {
  BIOMES_WITH_SMALL_ALTARS, BIOME_WAND_ALTAR_OFFSET_MAP, BIOME_POTION_ALTAR_OFFSET_MAP,
} from 'noita-telescope-full-pixels/spawn_config.js';
import {
  createWand, generateWand, generateNightmareWand, spawnSpecialWand, spawnWand, spawnWandAltar, getWandType, checkWandAltar,
} from 'noita-telescope-full-pixels/wand_generation.js';
import { WAND_TYPES } from 'noita-telescope-full-pixels/wand_config.js';
import {
  createPotion, createPowderPouch, spawnItem, spawnJar, checkPotionAltar,
} from 'noita-telescope-full-pixels/potion_generation.js';
import { GetRandomAction, MakeRandomSpell, generateShopItem } from 'noita-telescope-full-pixels/spell_generator.js';
import { unlockedSpells } from 'noita-telescope-full-pixels/unlocks.js';
import { generateUtilityBox } from 'noita-telescope-full-pixels/utility_box_generation.js';

const { spawnChest, spawnHeart, generateHolyMountainShops } = createChestPlacements({
  full: true, settings: appSettings, types: WAND_TYPES, wand: createWand, shop: generateShopItem,
  potion: createPotion, pouch: createPowderPouch, spell: MakeRandomSpell,
  dieUnlocked: () => unlockedSpells[363], round: roundRNGPos, duplicate: isDuplicateObject,
});

const rooms = createRoomPlacements({
  generate: generateWand, altar: spawnWandAltar, wandType: getWandType, round: roundHalfOfEven,
  randomSpell: MakeRandomSpell, action: GetRandomAction,
});
export const { getPitBossDrops } = rooms;

const callbacks = createSpawnCallbacks({
  full: true, settings: appSettings, callbacks: BIOME_SPAWN_FUNCTION_MAP, targetAt: getBiomeAtWorldCoordinates,
  enemies: BIOME_ENEMY_MAP, towers: TOWER_ENEMIES, generate: generateWand, nightmare: generateNightmareWand,
  round: roundHalfOfEven, scenes: PIXEL_SCENE_BIOME_MAP, load: loadPixelScene, roll: loadRandomPixelScene,
  offsets: PIXEL_SCENE_LIST_OFFSETS, backgrounds: backgroundFunctions, background: backgroundSprite,
  small: BIOMES_WITH_SMALL_ALTARS, wandOffset: BIOME_WAND_ALTAR_OFFSET_MAP, potionOffset: BIOME_POTION_ALTAR_OFFSET_MAP,
  checkWand: checkWandAltar, checkPotion: checkPotionAltar, box: generateUtilityBox, shop: generateShopItem,
  special: spawnSpecialWand, wand: spawnWand, chest: spawnChest, potion: createPotion, item: spawnItem,
  heart: spawnHeart, jar: spawnJar, dragon: rooms.getDragonDrops,
});

export const addStaticPixelScenes = createStaticPlacements({
  settings: appSettings, basins: HOLY_MOUNTAIN_BASIN_COLORS, sceneOnly: SCENE_ONLY_COLORS,
  generate: generateWand, load: loadPixelScene,
  dailyPotion: (seed, mode) => createPotion(seed, 0, 0, 0, 'normal', mode),
});

export const {
  scanSpawnFunctions, getSpecialPoIs, prescanSpawnFunctions, prescanWorkerRows, createWorkerScan, projectWorkerSpawns,
} = createSpawnScanner({
  full: true, config: GENERATOR_CONFIG, colors: BIOME_COLOR_TO_NAME, callbacks: BIOME_SPAWN_FUNCTION_MAP,
  enemies: BIOME_ENEMY_MAP, backgrounds: callbacks.backgroundFunctions, placements: callbacks.placementFunctions,
  settings: appSettings, targetAt: getBiomeAtWorldCoordinates, resolve: getResolvedBiome,
  duplicate: isDuplicateObject, spawn: callbacks.spawnSwitch,
  // The scene catalogue is replaced during worker setup and on retries.
  points: key => PIXEL_SCENE_SPAWN_DATA[key],
  temples: generateHolyMountainShops, ...rooms,
});
