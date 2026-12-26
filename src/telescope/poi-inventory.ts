import { poiBiome } from "./poi-biome";
import type { GenerationResult, POI } from "./telescope-adapter";
import { isAchievementPillarSegment } from "../data/pillars";
import { CONTAINER_TYPES, CHEST_ONLY_TYPES } from "./poi-containers";

/** These contain conditional rewards, not items already present in the seed.
 * Do not infer this from coordinates or from CONTAINER_TYPES: that set also
 * includes real shops, spawn groups, loadouts, and fixed scene pickups.
 *
 * Kolmisilmä (boss_centipede) is deliberately absent: its Sampo is already on
 * the pedestal BEFORE the fight. It remains an independently searchable item. */
export const BOSS_REWARD_TYPES = new Set([
  "triangle_boss",
  "alchemist_boss",
  "pyramid_boss",
  "dragon",
  "boss_spirit",
  "boss_wizard",
  "boss_ghost",
  "friend",
  "boss_sky",
  "islandspirit",
  "boss_robot",
  "boss_meat",
  "boss_pit",
  "boss_fish",
  "tiny",
]);

export type WorldPOI = POI & {
  pw: number;
  worldX: number;
  worldY: number;
  parentType?: string;
  parentId?: string;
  /** Available boss loot, not part of Sage's naturally spawned inventory. */
  isBossReward?: boolean;
  /** Display only: these objects are already emitted as independent records. */
  previewItems?: POI[];
  /** Display only: these rewards are also emitted once with isBossReward. */
  rewards?: POI[];
};

/** Preserve card previews without reintroducing them into the counted data.
 * Only UI rendering should combine these fields. Count flat records once;
 * filter isBossReward when comparing naturally spawned totals with Sage.
 * Loot-specific totals may inspect unexpanded `items`, never previews again. */
export function getPoiPreviewItems(poi: {
  [key: string]: unknown;
  items?: unknown;
  previewItems?: unknown;
  rewards?: unknown;
}): POI[] | undefined {
  for (const values of [poi.items, poi.previewItems, poi.rewards]) {
    if (Array.isArray(values)) return values;
  }
  return undefined;
}

/** Generated enemy groups dominate the searchable inventory. Preserve
 * every custom field and key order on the ordinary projection path. */
function standardEntities(items: unknown): items is POI[] {
  if (!Array.isArray(items)) return false;
  for (let i = 0; i < items.length; i++) {
    const child = items[i];
    if (child?.type !== "entity" || child.ignore || child.biome !== undefined ||
        typeof child.x !== "number" || typeof child.y !== "number" || typeof child.id !== "string") return false;
    const keys = Object.keys(child);
    if (keys.length !== 5 || keys[0] !== "type" || keys[1] !== "entity" ||
        keys[2] !== "x" || keys[3] !== "y" || keys[4] !== "id" || Object.getOwnPropertySymbols(child).length) return false;
  }
  return true;
}

/** Shared available-POI inventory, projected from live OR baked/cached
 * generation. Never mutate the raw generation: map markers and boss tooltips
 * still need the original loot, and changing counts must not require a rebake.
 *
 * An item is owned exactly once: either inside an unexpanded chest's `items`,
 * or as a standalone record. Boss loot is emitted once with isBossReward;
 * the parent's `rewards` array is only a preview, never another counted item. */
export function getAllPOIsFlat(
  result: Pick<GenerationResult, "poisByPW">,
): WorldPOI[] {
  const flat: WorldPOI[] = [];
  for (const [pwKey, pois] of Object.entries(result.poisByPW)) {
    const pw = Number.parseInt(pwKey.split(",")[0], 10);
    for (const poi of pois) appendWorldPOI(flat, pw, poi);
  }
  return flat;
}

/** The validated compact and ordinary creature paths produce the same named
 * search row. Create it in its final shape and keep source coordinates intact. */
export function namedEntity(child: POI, pw: number, poi: POI): WorldPOI {
  return {
    type: "entity", entity: child.entity, x: child.x, y: child.y, id: child.id, pw,
    parentType: poi.type, parentId: poi.id, biome: poi.biome, worldX: child.x, worldY: child.y,
    name: child.entity || "entity",
  };
}

/** Check the current fields on a restored inventory. A custom child, unlock
 * or reward always goes through the same projection as reports and tooltips. */
export function appendSearchPOI(flat: WorldPOI[], pw: number, poi: POI, nameOther: (poi: WorldPOI) => string) {
  if (poi.type === "enemies" && poi.item !== "pillar_segment" && standardEntities(poi.items)) {
    for (const child of poi.items) flat.push(namedEntity(child, pw, poi));
    return;
  }
  const start = flat.length;
  appendWorldPOI(flat, pw, poi);
  for (let i = start; i < flat.length; ++i) flat[i].name = nameOther(flat[i]);
}

/** Also used between packed creature runs, where the order of the
 * original world, its container and its children must stay intact. */
export function appendWorldPOI(flat: WorldPOI[], pw: number, poi: POI) {
  if (poi.type === "wand_alias") return;
  if (poi.item === "pillar_segment" && !isAchievementPillarSegment(poi))
    return;
  if (poi.type === "enemies" && standardEntities(poi.items)) {
    for (const child of poi.items) flat.push({
      type: "entity", entity: child.entity, x: child.x, y: child.y, id: child.id, pw,
      parentType: poi.type, parentId: poi.id, biome: poi.biome, worldX: child.x, worldY: child.y,
    });
    return;
  }
  const children = Array.isArray(poi.items)
    ? poi.items.filter((item: POI) => !item.ignore)
    : [];
  const isSpawnGroup = poi.type === "enemies" || poi.type === "props";
  const isRewardOwner = BOSS_REWARD_TYPES.has(poi.type);
  const expands =
    CONTAINER_TYPES.has(poi.type) && !CHEST_ONLY_TYPES.has(poi.type);
  const position = { pw, worldX: poi.x, worldY: poi.y, biome: poiBiome(poi) };

  if (!isSpawnGroup) {
    let entry: WorldPOI;
    if (isRewardOwner || expands) {
      const { items: _items, ...identity } = poi;
      entry = identity as WorldPOI;
    } else {
      entry = { ...poi } as WorldPOI;
    }
    // Copy metadata once, then write the projected fields in the same
    // order as before. Do not cache these copies: IDs/unlocks may change.
    entry.pw = pw;
    entry.worldX = position.worldX;
    entry.worldY = position.worldY;
    entry.biome = position.biome;
    if (isRewardOwner) entry.rewards = children;
    else if (expands) entry.previewItems = children;
    flat.push(entry);
  }
  if (expands || isRewardOwner) {
    for (const child of children) {
      const entry = { ...child } as WorldPOI;
      entry.pw = pw;
      entry.parentType = poi.type;
      entry.parentId = poi.id;
      if (isRewardOwner) entry.isBossReward = true;
      entry.biome = poiBiome(child) || position.biome;
      // Daily loadout children can carry (0,0) potion RNG coordinates;
      // their searchable world position is always Mina's spawn.
      const isLoadout = poi.type === "starting_loadout";
      entry.worldX = isLoadout ? poi.x : child.x ?? poi.x;
      entry.worldY = isLoadout ? poi.y : child.y ?? poi.y;
      if (isLoadout) { entry.x = poi.x; entry.y = poi.y; }
      flat.push(entry);
    }
  }
}
