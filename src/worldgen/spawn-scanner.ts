/**
 * Placement order and item rules derive from Lymm's noita-telescope (MIT,
 * copyright 2026 Lymm). See ../telescope/starting-equipment/LICENSE.txt.
 */
import type { EnemyPlan } from '../telescope/enemy-tables';
import { projectSpawns, type ProjectedSpawns } from '../telescope/spawn-projection';
import type { PixelScene, POI } from '../telescope/telescope-adapter';
import { createWangScan, tryWangScan } from '../telescope/wang-scan';
import { interiorSpawnBiome, type WorkerSpawns } from '../telescope/worker-spawns';
import { type BiomeLayout, getWorldSize } from './biome-layout';
import {
  scanAxis, scanWangLayers, tileToWorldCoordinates, visitTileSites, type ScanSite, type SpawnSite,
} from './spawn-grid';

type MapData = Omit<BiomeLayout, 'orbs'>;
type Scene = POI & Pick<PixelScene, 'key' | 'name' | 'width' | 'height'>;
type Perks = Record<string, unknown>;
type Point = { x: number; y: number; spawnFunctionIndex: number | null };
type Callback = { funcName: string; color: number; isPixelScene?: boolean; active?: boolean };
type Boss = (seed: number, pw: number) => POI | null;
type Room = (seed: number, ng: number, pw: number, perks: Perks, mode: string) => POI | null;
type SiteRules = {
  full: boolean;
  config: Record<string, { enabled: boolean; color: number }>;
  colors: Record<number, string>;
  callbacks: Record<string, readonly Callback[]>;
  enemies: EnemyPlan['lists'];
  backgrounds: ReadonlySet<string>;
  placements: ReadonlySet<string>;
  settings: { blockEdgeSpawns: boolean; showEnemies: boolean; gameMode: string };
  points: (key: string) => readonly Point[];
  targetAt: (map: MapData, x: number, y: number, ng: boolean, mode: string, noise: boolean) =>
    { biome: string | null } | null;
  resolve: (map: MapData, x: number, y: number, ng: boolean, mode: string) =>
    { biome: string | null; origBiome: string | null };
  duplicate: (a: POI, b: POI) => boolean;
  spawn: (map: MapData, biome: string, index: number, seed: number, ng: number, x: number, y: number,
    skip: boolean, perks: Perks, mode: string, trusted?: boolean, path?: boolean) => POI | null | undefined;
  temples: (seed: number, ng: number, pw: number, perks: Perks, mode: string) => POI[];
  eyeRoom: (seed: number, ng: number, pw: number, mode: string) => POI;
  hourglass: (seed: number) => POI;
  portal: (seed: number) => POI | null;
  cube: Room;
  egg: Room;
  snowyRoom: (seed: number, pw: number, perks: Perks) => POI[] | null;
  triangle: Boss;
  alchemist: Boss;
  dragon: Boss;
  pyramid: Boss;
  endShop: (seed: number, ng: number, plane: number) => POI | null;
};

const sourceCallbacks = new Set(['spawn_heart', 'spawn_chest', 'spawn_wands', 'spawn_potions']);
const lastCycle = 10;

function specialPois(rules: SiteRules, map: MapData, seed: number, ng: number, pw: number, plane: number,
  perks: Perks, mode: string) {
  const output: POI[] = [];
  const { config } = rules;
  function add(poi: POI | null) { if (poi) output.push(poi); }
  function present(name: string) {
    const room = config[name];
    if (!room.enabled || ng <= 0) return room.enabled;
    const color = room.color & 0xffffff;
    return map.pixels.some(value => (value & 0xffffff) === color);
  }
  const regular = ng === 0 && mode === 'normal';
  if (plane === 0) {
    if (config.temple_altar.enabled) output.push(...rules.temples(seed, ng, pw, perks, mode));
    if (present('snowcastle_hourglass_chamber')) output.push(rules.eyeRoom(seed, ng, pw, mode));
    if (regular && pw === 0) {
      if (config.snowcastle_cavern.enabled) output.push(rules.hourglass(seed));
      add(rules.portal(seed));
    }
    if (present('excavationsite_cube_chamber')) add(rules.cube(seed, ng, pw, perks, mode));
    if (present('robot_egg')) add(rules.egg(seed, ng, pw, perks, mode));
    if (regular) {
      if (config.snowcave_secret_chamber.enabled) output.push(...(rules.snowyRoom(seed, pw, perks) ?? []));
      if (config.wizardcave_entrance.enabled) add(rules.triangle(seed, pw));
      if (config.secret_lab.enabled) add(rules.alchemist(seed, pw));
      if (config.dragoncave.enabled) add(rules.dragon(seed, pw));
    }
  }
  if (pw === 0 && ng === 0) {
    // The classic fork also lists the pyramid drop on the vertical passes.
    if ((!rules.full || plane === 0) && config.pyramid_top.enabled) add(rules.pyramid(seed, pw));
    if (regular && (plane === 1 || plane === -1)) add(rules.endShop(seed, ng, plane));
  }
  return output;
}

function scanSites(rules: SiteRules, map: MapData, sites: SpawnSite[] | ProjectedSpawns, seed: number, ng: number,
  pw: number, plane: number, skip: boolean, perks: Perks, mode: string) {
  const width = getWorldSize(ng > 0, mode);
  const generatedSpawns: POI[] = [];
  const finalPixelScenes: Scene[] = [];
  const backgroundSprites: unknown[] = [];
  const pending: ScanSite[] = [];
  const scenes: Scene[] = [];
  // The kernel already prunes unsupported callbacks. For array fallback
  // build the same gate lazily per destination biome. Wobbling edge sites
  // must still be resolved by the full callback, including its remaps.
  const active: Record<string, boolean[]> | undefined =
    Array.isArray(sites) && rules.placements?.size ? Object.create(null) : undefined;
  function enabled(row: Callback) {
    return rules.backgrounds.has(row.funcName) || (row.active !== false && rules.placements.has(row.funcName));
  }
  let cycle = 0;
  let previousX: number | undefined, previousY: number | undefined, centerBiome: string | null = null;

  function accept(value: POI) {
    if (rules.full && value.type === 'bg_sprites') backgroundSprites.push(...value.sprites);
    else generatedSpawns.push(value);
  }

  function visit(site: ScanSite) {
    const { sourceBiome, x, y, callback } = site;
    let index = site.spawnFunctionIndex;
    let target: string | null | undefined;
    let trusted = site.fromPixelScene || callback !== undefined;
    if (site.fromPixelScene) {
      const cx = site.sceneCenterX ?? x, cy = site.sceneCenterY ?? y;
      if (previousX !== cx || previousY !== cy) {
        centerBiome = rules.targetAt(map, cx, cy, ng > 0, mode, true)?.biome ?? null;
        previousX = cx;
        previousY = cy;
      }
      target = centerBiome;
      if (target && target !== sourceBiome) {
        const color = rules.callbacks[sourceBiome]?.[index]?.color;
        if (color == null) return;
        index = rules.callbacks[target]?.findIndex(row => row.color === color) ?? -1;
        if (index < 0) return;
      }
    } else {
      if (callback === undefined) target = interiorSpawnBiome(map, width, x, y, rules.colors);
      else if (site.direct) target = callback;
      if (target === undefined) {
        const scan = rules.resolve(map, scanAxis(x), scanAxis(y), ng > 0, mode);
        if (scan.biome !== scan.origBiome) return;
        const name = rules.callbacks[sourceBiome]?.[index]?.funcName;
        target = sourceCallbacks.has(name) ? rules.resolve(map, x, y, ng > 0, mode).origBiome : scan.origBiome;
      } else trusted = true;
    }
    if (!target) return;
    if (active && trusted) {
      const indices = active[target] ??= rules.callbacks[target]?.map(enabled) ?? [];
      if (!indices[index]) return;
    }
    const value = site.enemies ?? rules.spawn(map, callback ?? target, index, seed, ng, x, y,
      skip, perks, mode, trusted, site.openPath);
    if (!value) return;
    value.biome = target;
    if (sourceBiome !== target) {
      value.originalBiome = sourceBiome;
      value.originalX = x;
      value.originalY = y;
    }
    if (value.type === 'pixel_scene') {
      if (cycle < lastCycle) scenes.push(value as Scene);
      else generatedSpawns.push(value);
    } else accept(value);
  }

  function expand(scene: Scene) {
    const biome = scene.biome || rules.targetAt(map, scene.x, scene.y, ng > 0, mode, true)?.biome;
    if (!biome) return;
    const callbacks = rules.callbacks[biome];
    if (!callbacks?.length) return;
    const laboratory = scene.name.includes('laboratory');
    const shop = !laboratory && scene.name.includes('shop');
    const centerX = scene.x + Math.floor(scene.width / 2);
    const centerY = scene.y + Math.floor(scene.height / 2);
    let items: POI[] | undefined;
    for (const point of rules.points(scene.key)) {
      const index = point.spawnFunctionIndex;
      if (index === null || (index >= 0 && !callbacks[index])) continue;
      const x = scene.x + point.x, y = scene.y + point.y;
      const nested = index >= 0 && callbacks[index].isPixelScene;
      if (!nested && !laboratory && !shop) {
        pending.push({ sourceBiome: biome, x, y, spawnFunctionIndex: index, fromPixelScene: true,
          sceneCenterX: centerX, sceneCenterY: centerY });
        continue;
      }
      const value = rules.spawn(map, biome, index, seed, ng, x, y, skip, perks, mode);
      if (!value) continue;
      if (nested) {
        if (value.type === 'pixel_scene') scenes.push(value as Scene);
        else if (rules.full && value.type === 'bg_sprites') accept(value);
      } else if (value.item === (laboratory ? 'potion' : 'spell')) {
        (items ??= []).push(value);
      }
    }
    const x = scene.x + scene.width / 2, y = scene.y + scene.height / 2;
    if (items) {
      if (laboratory) {
        const unique: POI[] = [];
        for (const item of items) {
          const previous = unique.find(entry => rules.duplicate(entry, item));
          if (!previous) unique.push(item);
          else {
            if (previous.amount && item.amount) previous.amount += item.amount;
            previous.count = (previous.count || 1) + 1;
          }
        }
        items = unique;
      }
      generatedSpawns.push({ type: laboratory ? 'laboratory' : 'shop', items, x, y, biome });
    }
    if (scene.name === 'trailer_altar') generatedSpawns.push({ type: 'item', item: 'trailer_altar', x, y, biome });
    if (scene.name === 'meditation_cube_visual') {
      generatedSpawns.push({ type: 'item', item: 'meditation_cube', x: scene.x + 20, y: scene.y - 41, biome });
    }
  }

  visitTileSites(sites, ng, pw, plane, mode, visit, accept);
  // Explicit scene callbacks append to the current breadth-first wave.
  // Ordinary callbacks discovered inside those scenes run in the next wave.
  for (cycle = 1; scenes.length && cycle <= lastCycle; cycle++) {
    for (let i = 0; i < scenes.length; i++) {
      finalPixelScenes.push(scenes[i]);
      expand(scenes[i]);
    }
    scenes.length = 0;
    previousX = previousY = undefined;
    for (const point of pending) visit(point);
    pending.length = 0;
  }
  return rules.full ? { generatedSpawns, finalPixelScenes, backgroundSprites } : { generatedSpawns, finalPixelScenes };
}

export function createSpawnScanner(rules: SiteRules) {
  return {
    prescanSpawnFunctions(layers: Parameters<typeof scanWangLayers>[0], ng: boolean, mode = 'normal') {
      return scanWangLayers(layers, ng, mode, rules.callbacks);
    },
    prescanWorkerRows(layers: Parameters<typeof tryWangScan>[0], ng: boolean, mode = 'normal') {
      return tryWangScan(layers, ng, mode, rules.callbacks, tileToWorldCoordinates);
    },
    createWorkerScan(ng: boolean, mode = 'normal') {
      return createWangScan(ng, mode, rules.callbacks, tileToWorldCoordinates);
    },
    projectWorkerSpawns(packet: WorkerSpawns, data: MapData, pw: number, short: boolean, elevators: number[],
      seed: number, ng: number) {
      if (Array.isArray(packet)) return;
      const { settings } = rules;
      return projectSpawns(packet, data, pw, short, elevators, rules.full, settings.blockEdgeSpawns, rules.colors,
        rules.callbacks, rules.backgrounds, rules.placements,
        settings.showEnemies && settings.gameMode === 'normal' ? { seed, ng, lists: rules.enemies } : undefined);
    },
    scanSpawnFunctions(data: MapData, sites: SpawnSite[] | ProjectedSpawns, seed: number, ng: number, pw: number,
      plane: number, skip = true, perks: Perks = {}, mode = 'normal') {
      return scanSites(rules, data, sites, seed, ng, pw, plane, skip, perks, mode);
    },
    getSpecialPoIs(data: MapData, seed: number, ng: number, pw: number, plane: number, perks: Perks = {}, mode = 'normal') {
      return specialPois(rules, data, seed, ng, pw, plane, perks, mode);
    },
  };
}
