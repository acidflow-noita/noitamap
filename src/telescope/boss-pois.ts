import type { GenerationResult, POI } from "./telescope-adapter";
import bosses from "../data/bosses.json";

type Scene = { name: string; key?: string; x: number; y: number };
type World = {
  pw: number;
  gameMode?: string;
  bakedCreatureVersion?: number;
  worldSize: number;
  worldCenter: number;
  biomeData: { pixels: ArrayLike<number>; w?: number };
  scenes: Scene[];
};

// Real bosses only. parallel_alchemist / parallel_tentacles are separate
// creatures, never aliases for their non-shadow counterparts.
const BOSS_TYPES: Record<string, string> = {
  boss_dragon: "dragon",
  boss_gate: "triangle_boss",
  boss_alchemist: "alchemist_boss",
  boss_limbs: "pyramid_boss",
  maggot_tiny: "tiny",
  fish_giga: "boss_fish",
  boss_spirit: "islandspirit",
  friend_boss: "friend",
  mestari_boss: "boss_wizard",
  dragon: "dragon",
  triangle_boss: "triangle_boss",
  alchemist_boss: "alchemist_boss",
  pyramid_boss: "pyramid_boss",
  tiny: "tiny",
  boss_fish: "boss_fish",
  islandspirit: "islandspirit",
  friend: "friend",
  boss_wizard: "boss_wizard",
  boss_ghost: "boss_ghost",
  boss_robot: "boss_robot",
  boss_meat: "boss_meat",
  boss_sky: "boss_sky",
  boss_pit: "boss_pit",
  pit_boss: "boss_pit",
  boss_centipede: "boss_centipede",
};
const MAIN_ONLY = new Set([
  "tiny", "pyramid_boss", "boss_pit", "boss_fish", "boss_sky", "islandspirit", "boss_centipede",
]);
const bossType = (poi: POI) => BOSS_TYPES[poi.type === "entity" ? String(poi.entity) : poi.type];

const nightmareBosses = bosses.filter(b => b.maps.includes("nightmare-main-branch"));
const NIGHTMARE_ROSTER = new Set(nightmareBosses.map(b => b.bossType));
const dragonReference = nightmareBosses.find(b => b.bossType === "dragon");
const availableInNightmare = (poi: POI) => {
  const type = bossType(poi);
  // Older bakes labelled dragons inferred from Regular's room with this nameKey.
  // A scanned spawn_dragonspot carries the biome of the actual spawn pixel.
  if (type === "dragon" && poi.biome === "dragoncave" && poi.nameKey === "animal_boss_dragon") return false;
  return !type || NIGHTMARE_ROSTER.has(type);
};
const seededDragon = (p: POI) => bossType(p) === "dragon" && p.locationSource !== "static-nightmare";

// orbroom_07.lua places pitcheck_b at (-64, 256) relative to its room.
// The trigger spawns the boss another (-160, 256) from there. Keep the
// historical coordinates for links and leave the rolled wands intact.
function placePitBoss(boss: POI, roomX: number, roomY: number): POI {
  if (boss.x !== 3750 || boss.y !== 1100) return boss;
  const dx = roomX - 224 - boss.x, dy = roomY + 512 - boss.y;
  const move = (poi: POI) => {
    if (!Number.isFinite(poi.x) || !Number.isFinite(poi.y)) return poi;
    return { ...poi, linkPosition: { x: poi.x, y: poi.y }, x: poi.x + dx, y: poi.y + dy };
  };
  const placed = move(boss);
  if (Array.isArray(boss.items)) placed.items = boss.items.map(move);
  return placed;
}

// These biome scripts EntityLoad their boss without a PW guard:
// data/scripts/biomes/{mestari_secret,ghost_secret,roboroom,meatroom}.lua.
// Keep the map's existing display offsets (not exact entity spawn pixels),
// but anchor them to the actual biome cell, in the actual world's dimensions.
// Names/nameKeys are the existing common.csv entries, not inferred translations.
const ROOM_BOSSES = [
  {
    color: 0x1f3b62, biome: "mestari_secret", dx: 285, dy: 330,
    type: "boss_wizard", name: "Mestarien mestari", nameKey: "animal_boss_wizard",
    items: [
      { type: "item", item: "wandstone", nameKey: "item_wandstone", name: "Sauvan Ydin" },
      ...["RESET", "ADD_TRIGGER", "ADD_TIMER", "ADD_DEATH_TRIGGER", "DUPLICATE"].map(
        (spell) => ({ type: "item", item: "spell", spell }),
      ),
    ],
  },
  {
    color: 0x1f3b64, biome: "ghost_secret", dx: 256, dy: 256,
    type: "boss_ghost", name: "Unohdettu", nameKey: "animal_boss_ghost",
    items: [
      { type: "item", item: "sunseed", name: "Sun Seed" },
      { type: "item", item: "full_heal", name: "Full Health Regeneration" },
    ],
  },
  {
    color: 0x9d893d, biome: "roboroom", dx: 163, dy: 371,
    type: "boss_robot", name: "Kolmisilmän silmä", nameKey: "animal_boss_robot",
    items: [{ type: "item", item: "perk", perk: "map", name: "Spatial Awareness" }],
  },
  {
    color: 0x796620, biome: "meatroom", dx: 259, dy: 256,
    type: "boss_meat", name: "Kolmisilmän sydän", nameKey: "animal_boss_meat",
    items: [{ type: "wand", sprite: "custom/chainsaw", name: "Saha" }],
  },
];

// static_spawns.js models the Meat Realm boss's death.lua reward as a
// loose wand with the full deck and stats. Keep its old links, but give
// only the boss drop a marker, a search entry and an inventory record.
function mergeSaha(pois: POI[], bossIndex: number, world: World) {
  const boss = pois[bossIndex];
  const isSaha = (poi: POI) => poi.type === "wand" && poi.sprite === "custom/chainsaw";
  const drop = boss.items?.find(isSaha);
  if (!drop) return;
  const index = pois.findIndex(p => isSaha(p) && p.biome === "meatroom"
    && p.x === boss.x - 3 && p.y === boss.y);
  if (index < 0) return;

  const { x, y, id, ...details } = pois[index];
  const previousId = id ?? `d-pw_${world.pw}_0_wand_${x}_${y}_${index}`;
  // Generated URLs include the root's array index. Reserve the old slot
  // without a sprite or inventory item so subsequent URLs stay unchanged.
  pois[index] = {
    type: "wand_alias", id: previousId, x, y,
    // Only a publication that still contains both records has the extra
    // sprite. Earlier single-body bakes already clear this area with the boss.
    ...(world.bakedCreatureVersion ? { bakedLooseWand: true } : {}),
  };
  const reward = { ...details, ...drop, previousId };
  pois[bossIndex] = { ...boss, items: boss.items.map((p: POI) => p === drop ? reward : p) };
}

/** One policy after BOTH main-thread and PW-worker generation. Also used by
 * the baker through generateDynamicMap; never duplicate native RNG boss loot.
 * Missing room biomes (e.g. NG+/Nightmare) do not get invented fixed bosses.
 */
export function completeBossPOIs(pois: POI[], world: World): POI[] {
  const result: POI[] = [];
  const seen = new Map<string, number>();
  const nightmare = world.gameMode === "nightmare";
  const available = nightmare ? pois.filter(availableInNightmare) : pois;
  const dropReference = nightmare && (world.pw !== 0 || available.some(seededDragon));
  for (let poi of available) {
    if (dropReference && poi.locationSource === "static-nightmare") continue;
    const type = bossType(poi);
    if (!type) {
      result.push(poi);
      continue;
    }
    if (world.pw !== 0 && MAIN_ONLY.has(type)) continue;
    if (type === "boss_robot") {
      poi = { ...poi, name: "Kolmisilmän silmä", nameKey: "animal_boss_robot" };
    }
    // NG+ can contain several dragons at different locations. Collapse only
    // repeat emissions of the SAME dragon (including vertical-scan repeats).
    const key = type === "dragon" ? `${type}:${poi.x},${poi.y}` : type;
    const index = seen.get(key);
    if (index === undefined) {
      seen.set(key, result.length);
      result.push(poi);
    } else if (result[index].type !== type && poi.type === type) {
      result[index] = poi; // Prefer the native loot-bearing boss over an entity alias.
    }
  }

  if (nightmare) {
    if (world.pw === 0 && dragonReference && !result.some(p => bossType(p) === "dragon")) {
      result.push({
        type: "dragon", name: dragonReference.name, nameKey: "animal_boss_dragon",
        x: dragonReference.x, y: dragonReference.y, locationSource: "static-nightmare",
      });
    }
    return result;
  }

  const add = (poi: POI) => {
    const type = bossType(poi);
    if (type && seen.has(type)) return;
    if (type) seen.set(type, result.length);
    result.push(poi);
  };
  const pixels = world.biomeData.pixels;
  const width = world.biomeData.w || pixels.length / 48;
  if (!Number.isInteger(width) || width <= 0) return result;
  const offsetX = world.pw * world.worldSize * 512;
  for (let i = 0; i < pixels.length; i++) {
    const color = pixels[i] & 0xffffff;
    const room = ROOM_BOSSES.find((r) => r.color === color);
    if (!room && color !== 0xffd107) continue;
    const x = ((i % width) - world.worldCenter) * 512 + offsetX;
    const y = (Math.floor(i / width) - 14) * 512;
    if (!room) {
      const pit = seen.get("boss_pit");
      if (pit !== undefined) result[pit] = placePitBoss(result[pit], x, y);
      continue;
    }
    add({
      type: room.type, name: room.name, nameKey: room.nameKey, biome: room.biome,
      x: x + room.dx, y: y + room.dy,
      items: room.items.map((item) => ({ ...item })),
    });
  }

  // friend_1..6.lua use the same SetRandomSeed(24, 32) in every world.
  // Use Telescope's already-selected inhabited cavern, not a second RNG roll
  // or an empty friendroom. Preserve the existing representative companion
  // marker and display spacing; the cavern itself contains no entity sprites.
  for (const scene of world.scenes) {
    if (scene.name !== "cavern") continue;
    const col = Math.floor((scene.x - offsetX) / 512) + world.worldCenter;
    const row = Math.floor(scene.y / 512) + 14;
    if (col < 0 || col >= width || row < 0 || row >= 48) continue;
    const room = (pixels[row * width + col] & 0xffffff) - 0x6db559;
    if (room < 1 || room > 6) continue;
    const biome = `friend_${room}`;
    add({
      type: "friend", name: "Toveri", nameKey: "animal_friend", biome,
      x: scene.x + 256, y: scene.y + 256,
      items: [{ type: "item", item: "full_heal", name: "Full Health Regeneration" }],
    });
    if (!result.some((p) => p.type === "entity" && p.entity === "ultimate_killer")) {
      result.push({
        type: "entity", entity: "ultimate_killer", name: "Kauhuhirviö", biome,
        x: scene.x + 186, y: scene.y + 256,
      });
    }
    // The legacy record represents the middle fruit. Keep its link and
    // display offset. The other two pickups use cavern.png's spawn cells.
    const fruit = new Set<number>();
    for (let i = 0; i < result.length; i++) {
      const poi = result[i];
      if (poi.type !== "item" || poi.item !== "gourd" || poi.biome !== biome) continue;
      const dx = poi.x - scene.x;
      fruit.add(dx);
      if (dx === 256 && poi.y !== scene.y + 345) result[i] = { ...poi, y: scene.y + 345 };
    }
    if (fruit.has(256)) {
      if (!fruit.has(219)) result.push({ type: "item", item: "gourd", x: scene.x + 219, y: scene.y + 352, biome });
      if (!fruit.has(297)) result.push({ type: "item", item: "gourd", x: scene.x + 297, y: scene.y + 354, biome });
    }
  }
  const meatBoss = seen.get("boss_meat");
  if (meatBoss !== undefined) mergeSaha(result, meatBoss, world);
  return result;
}

/** Repair previously baked POIs too; terrain pixels themselves have not changed. */
export function completeGenerationBossPOIs<T extends Pick<GenerationResult, "gameMode" | "reportInventory" | "poisByPW" | "pixelScenesByPW" | "worldSize" | "worldCenter" | "biomeData" | "bakedCreatureSpritesVersionByPW">>(result: T): T {
  const poisByPW = { ...result.poisByPW };
  let staleInventory = false;
  for (const [key, pois] of Object.entries(poisByPW)) {
    const [pw, vertical] = key.split(",").map(Number);
    const nightmare = result.gameMode === "nightmare";
    if (vertical !== 0 && !nightmare) continue;
    const repaired = vertical === 0 ? completeBossPOIs(pois, {
      pw, gameMode: result.gameMode, worldSize: result.worldSize, worldCenter: result.worldCenter,
      bakedCreatureVersion: result.bakedCreatureSpritesVersionByPW?.[pw],
      biomeData: result.biomeData, scenes: result.pixelScenesByPW?.[key] ?? [],
    }) : pois.filter(availableInNightmare);
    poisByPW[key] = repaired;
    if (result.reportInventory && (repaired.length !== pois.length || (nightmare && repaired.some((p, i) => p !== pois[i]))))
      staleInventory = true;
  }
  return { ...result, poisByPW, ...(staleInventory && { reportInventory: undefined }) };
}
