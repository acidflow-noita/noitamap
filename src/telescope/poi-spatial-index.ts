import { preparedWorldPart } from "./prepared-world-cache";
import { CONTAINER_TYPES, CHEST_ONLY_TYPES } from "./poi-containers";
/**
 * poi-spatial-index.ts
 *
 * Builds a Flatbush spatial index over all POIs from a GenerationResult,
 * and loads the static spritesheet + atlas for rendering markers.
 */

import Flatbush from "flatbush";
import MarkerIndexWorker from './marker-index-worker?worker';
import { indexMarkerBounds } from './marker-bounds';
import { createGenerationCheckpoint, yieldMapTask } from './generation-task';
import type { GenerationResult, POI } from "./telescope-adapter";
import { applySpoilerFree } from "../spoiler-free";
import { isSkipCreatures } from "../skip-creatures";
import spells from "../data/spells.json";
import { PILLAR_PLACES } from "../data/pillars";
import { getMimicSpriteKey } from './poi-mimics';
import { canonicalEntityId } from './entity-canonical';
import spritesheetRevision from '../data/spritesheet-revision.json';
import { immutableTelescopeAssets, revisionedAssetUrl } from './immutable-assets';
import { url as markerAtlasUrl, revision as markerAtlasRevision } from 'virtual:noitamap-marker-atlas';
import { createPortalCardMarkers } from '../portals/card-data';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface AtlasEntry {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Original atlas pixels and the physics material declared by the entity. */
  physics?: { source: string; material: string; normalMapped: boolean };
  /** Sprite offset X (hotspot X from left edge) */
  ox?: number;
  /** Sprite offset Y (hotspot Y from top edge) */
  oy?: number;
}

export interface MarkerItem {
  poi: POI;
  pw: number;
  spriteKey: string | string[];
  osdX: number;
  osdY: number;
  w: number;
  h: number;
}

export interface MarkerData {
  index: Flatbush;
  spritesheet: HTMLImageElement;
  atlas: Record<string, AtlasEntry>;
  items: MarkerItem[];
  /** Bounding box origin in OSD viewport coordinates. */
  originX: number;
  originY: number;
  /** Bounding box dimensions in OSD viewport coordinates. */
  bboxWidth: number;
  bboxHeight: number;
}

// ─── Spritesheet + Atlas cache ──────────────────────────────────────────────

let cachedSpritesheet: HTMLImageElement | null = null;
let cachedAtlas: Record<string, AtlasEntry> | null = null;
let spritesheetLoading: Promise<HTMLImageElement> | null = null;
let atlasLoading: Promise<Record<string, AtlasEntry>> | null = null;

async function loadSpritesheet(): Promise<HTMLImageElement> {
  if (cachedSpritesheet) return cachedSpritesheet;
  return spritesheetLoading ??= (async () => {
    const source = `./assets/spritesheet.png?v=${spritesheetRevision}`;
    let local: string | undefined;
    try {
      const response = await immutableTelescopeAssets.fetch('marker-spritesheet', spritesheetRevision,
        () => fetch(source, { cache: 'force-cache', signal: AbortSignal.timeout(30000) }));
      if (response.ok) local = URL.createObjectURL(await response.blob());
    } catch { /* Sites restricting fetch can still permit same-origin images. */ }
    const image = (url: string) => new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
    try {
      cachedSpritesheet = local
        ? await image(local).catch(() => image(source))
        : await image(source);
      return cachedSpritesheet;
    } finally {
      if (local) URL.revokeObjectURL(local);
    }
  })().finally(() => { spritesheetLoading = null; });
}

async function loadAtlas(): Promise<Record<string, AtlasEntry>> {
  if (cachedAtlas) return cachedAtlas;
  return atlasLoading ??= immutableTelescopeAssets.fetch('marker-atlas', markerAtlasRevision,
    () => fetch(revisionedAssetUrl(markerAtlasUrl, markerAtlasRevision), { cache: 'force-cache', signal: AbortSignal.timeout(30000) }))
  .then(response => { if (!response.ok) throw Error('Marker atlas unavailable'); return response.json(); })
  .catch(async () => (await import("../data/atlas.json")).default)
  .then(atlas => {
    cachedAtlas = atlas;
    return cachedAtlas!;
  }).finally(() => { atlasLoading = null; });
}

// ─── Coordinate conversion ─────────────────────────────────────────────────

// ─── Multi-frame sprite first-frame dimensions ─────────────────────────────
export const FIRST_FRAME_SIZE: Record<string, { w: number; h: number }> = {
  "item:torch": { w: 16, h: 16 },
  "item:heart": { w: 20, h: 20 },
  "item:heart_extrahp": { w: 20, h: 20 },
  "item:heart_extrahp_evil": { w: 20, h: 20 },
};

// ─── Sprite key resolution ──────────────────────────────────────────────────

// Spell ID → complete card, including the native action-type background.
// Handles ID/filename mismatches such as LASER_LUMINOUS_DRILL.
let _spellIdToSpriteKey: Map<string, string> | null = null;
function resolveSpellKey(spellId: string): string {
  if (!_spellIdToSpriteKey) {
    _spellIdToSpriteKey = new Map();
    for (const s of spells) {
      _spellIdToSpriteKey.set(s.id, `spell:card/${s.sprite.replace(/\.png$/, "")}`);
    }
  }
  // Some spawners emit lowercase ids (e.g. static_spawns' 'rainbow_trail');
  // spells.json ids are UPPERCASE, so normalize before the exact-match lookup.
  return (
    _spellIdToSpriteKey.get(spellId) ??
    _spellIdToSpriteKey.get(spellId.toUpperCase()) ??
    `spell:card/${spellId.toLowerCase()}`
  );
}

// Telescope wand `sprite` values that don't line up with any committed atlas
// `wand:` key. Map them to the real atlas key so they render on the map (the
// marker renderer only draws from the atlas — no per-marker data.zip fallback).
//
// NOTE: custom/kantele, custom/flute, and custom/experimental_wand_1/2 are NOT
// remapped here — build-spritesheet bakes rotated wand:custom/<name> sprites
// from their source PNGs, so resolveWandSpriteKey's full-path lookup finds them
// directly (correct image + correct tip-up orientation).
const WAND_SPRITE_REMAP: Record<string, string> = {};

// A handful of perk ids don't match their atlas icon filename (the atlas keys
// are item:perks/<icon filename>, not item:perks/<perk id>). Map the id to the
// real icon file so the marker/card/search icon resolves.
const PERK_ICON_REMAP: Record<string, string> = {
  wand_radar: "radar_wand",
  item_radar: "radar_item",
  moon_radar: "radar_moon",
  bleed_oil: "oil_blood",
  bleed_gas: "gas_blood",
  no_more_knockback: "no_player_knockback",
};

/** Atlas key for a perk id's in-world icon (item:perks/<icon filename>). */
export function perkAtlasKey(perkId: string): string {
  const id = String(perkId).toLowerCase();
  return `item:perks/${PERK_ICON_REMAP[id] || id}`;
}

/**
 * Resolve a telescope wand `sprite` string to an atlas key.
 *
 * Telescope sprites come as either a bare name ("wand_0001"), a "custom/<name>"
 * path, or a starting-loadout basename ("custom/handgun"). The baked atlas keys
 * are `wand:<relative path under items_gfx/wands>` — which for custom wands KEEPS
 * the "custom/" segment (wand:custom/good_01) but for handgun/bomb_wand is just
 * the basename (wand:handgun). So try, in order: explicit remap, the full path,
 * then the basename. Returns the first key present in the atlas; if none match
 * (atlas missing in tests, or sprite genuinely absent) falls back to the
 * full-path key so the data.zip fallback in getPOISpriteFirstFrame can try.
 */
function resolveWandSpriteKey(sprite: string, atlas?: Record<string, AtlasEntry>): string {
  const clean = sprite.replace(/\.png$/, "");
  const remapped = WAND_SPRITE_REMAP[clean];
  if (remapped) {
    if (!atlas || atlas[remapped]) return remapped;
  }
  const fullKey = `wand:${clean}`;
  const base = clean.slice(clean.lastIndexOf("/") + 1);
  const baseKey = `wand:${base}`;
  if (atlas) {
    if (atlas[fullKey]) return fullKey;
    if (atlas[baseKey]) return baseKey;
    if (remapped && atlas[remapped]) return remapped;
  }
  return fullKey;
}

function getSpriteKey(poi: POI, atlas?: Record<string, AtlasEntry>): string | string[] | null {
  const mimic = getMimicSpriteKey(poi);
  if (mimic) return mimic;
  // Spells inside containers have {type: 'item', item: 'spell', spell: 'SPELL_ID'}
  if (poi.type === "item" && poi.item === "spell" && (poi as any).spell) {
    return resolveSpellKey(String((poi as any).spell));
  }

  if (poi.type === "spell" && (poi as any).item) {
    return resolveSpellKey(String((poi as any).item));
  }

  if (poi.type === "wand" && poi.sprite) {
    return resolveWandSpriteKey(poi.sprite, atlas);
  }

  if (poi.type === "item" && poi.item) {
    const item = poi.item;
    // New upstream oil-receptacle reward: the unfilled bottle uses the base
    // flask sprite, not an invented liquid or a missing item:potion_empty key.
    if (item === "potion_empty") return "item:potion";
    if (item === "potion" || item === "potion_normal") {
      const mat = (poi as any).material;
      if (atlas && mat) {
        const key = `item:potion:${mat === "ambrosia" ? "magic_liquid_protection_all" : mat}`;
        if (atlas[key]) return key;
      }
      return "item:potion";
    }
    if (item === "pouch" || item === "powder_stash_pouch") {
      const mat = (poi as any).material;
      if (atlas && mat) {
        const key = `item:pouch:${mat === "ambrosia" ? "magic_liquid_protection_all" : mat}`;
        if (atlas[key]) return key;
      }
      return "item:pouch";
    }
    if (item === "powder_stash") return "item:powder_stash";
    if (item === "gold") return "item:goldnugget";
    if (item === "heart") return "item:heart_extrahp";
    if (item === "heart_bigger" || item === "heart_extra") return "item:heart_extrahp";
    if (item === "full_heal") return "item:heart";
    if (item === "chest") return "item:chest";
    if (item === "great_chest") return "item:chest_random_super";
    if (item === "chest_present") return "item:chest_present";
    if (item === "spell_refresh") return "item:spell_refresh";
    if (item === "broken_wand") return "item:broken_wand";
    if (item === "jar") return "item:jar";
    // The raw items_gfx bomb icon (item:bomb) is an 8x8 sprite that reads as a
    // gold blob on the map. Use the recognizable Bomb spell action icon instead.
    if (item === "bomb") return "spell:bomb";
    if (item === "bomb_holy") return "item:bomb_holy";
    if (item === "bomb_holy_giga") return "item:bomb_holy_giga";
    if (item === "torch") return "item:torch";
    // Wand Core (Sauvan Ydin): the items_gfx sprite is a tiny 8x8 stone; the
    // ui_gfx icon is the recognizable inventory version.
    if (item === "wandstone") return "ui_item:wandstone";
    // Essences (Essence of Earth/Air/Water/Spirits/Fire). The id carried in
    // `material` maps to atlas essence:<material>. Earth uses the 'laser' key.
    if (item === "essence") {
      const mat = (poi as any).material;
      if (mat) {
        const key = `essence:${mat}`;
        if (!atlas || atlas[key]) return key;
      }
      return "essence:laser";
    }
    if (item === "orb") {
      if ((poi as any).collected) return "item:orbs/orb"; // empty orb — spell already collected
      // Orb with spell still inside — show specific orb image
      const orbIdx = (poi as any).orbIndex;
      if (typeof orbIdx === "number") {
        const specificKey = `item:orbs/orb_${String(orbIdx).padStart(2, "0")}`;
        if (atlas && atlas[specificKey]) return specificKey;
      }
      return "ui_item:orb"; // generic Orb of Knowledge icon
    }
    if (item === "perk") {
      // Parallel-world perks are travel-order dependent and unknowable — show
      // the "unidentified" question-mark sprite instead of a concrete perk.
      if ((poi as any).unknown) return "spell:unidentified";
      // Specific perk by id (e.g. {item:'perk', perk:'critical_hit'} →
      // item:perks/critical_hit). Falls back to the generic perk icon.
      const perkId = (poi as any).perk;
      if (perkId) {
        const key = perkAtlasKey(String(perkId));
        if (!atlas || atlas[key]) return key;
      }
      return "item:perk";
    }
    if (item === "emerald_tablet") return "item:emerald_tablet";
    // Lore books (A Cunning Contraption, Alchemist's Note, ...) use the small
    // book prop sprite. The Mestarien mestari room "book" is a regular brown
    // book in-world, so it uses the full-size book sprite (item:book).
    if (item === "book") {
      if ((poi as any).nameKey === "booktitle_mestari") return "item:book";
      return "item:book_s";
    }
    // Achievement Pillar segments. Structural pieces (base/fade/cap) are always
    // full colour; engraved achievement segments use the grayscale twin when locked.
    if (item === "pillar_segment") {
      const code = (poi as any).segCode as string;
      const locked = (poi as any).locked as boolean;
      if (!code) return "pillar:pillar_part";
      if (code === "fade") return "pillar:pillar_part_fade";
      if (code.startsWith("pillar_end_")) return `pillar:${code}`;
      return `${locked ? "pillar_gray:pillar_part_" : "pillar:pillar_part_"}${code}`;
    }
    // Paha Silmä (Evil Eye): use the ui_gfx inventory icon (ui_item:evil_eye);
    // the items_gfx world sprite (item:evil_eye) reads wrong on the map.
    if (item === "paha_silma") return "ui_item:evil_eye";
    // Eggs: egg_purple/egg_slime have an items_gfx sprite (item:egg_*); the
    // other variants (fire/monster) only exist as baked entity sprites, so fall
    // back to enemy:egg_* when there's no item: key.
    if (item === "egg" || item.startsWith("egg_")) {
      const k = `item:${item}`;
      if (!atlas || atlas[k]) return k;
      const e = `enemy:${item}`;
      if (atlas[e]) return e;
      return k;
    }
    // Karl (racecar) and Essence Eater have no item:* sprite — use the entity sprite.
    if (item === "karl") return "enemy:racing_cart";
    if (item === "essence_eater") return "enemy:essence_eater";
    // Essence stones (Essence Eater conversions + chest/potion loot). Telescope
    // emits bare Finnish ids with no matching item:<id> atlas key; map each to
    // its items_gfx sprite. Tannerkivi's id (stonestone) already matches its
    // atlas key item:stonestone, so it resolves via the default item:<id> path.
    if (item === "vuoksikivi") return "item:waterstone"; // Essence of Water
    if (item === "kiuaskivi") return "item:brimstone"; // Essence of Fire
    if (item === "ukkoskivi") return "item:thunderstone"; // Essence of Air
    if (item === "kakkakikkare") return "item:kakke"; // Essence of Spirits
    // Sampo: the legendary artifact has no item:* icon — use the entity sprite.
    if (item === "sampo") return "enemy:sampo";
    // Greed die (chest/utility-box loot): use the prop sprite (no item: key).
    if (item === "greed_die") return "prop:greed_die";
    // Altar-sacrifice props: no item:* sprite, use the baked entity sprites.
    if (item === "worm_crystal") return "enemy:physics_worm_deflector_crystal";
    // Greed-Cursed Crystal: the game reuses the worm deflector crystal sprite
    // tinted green via material (greed_crystal.xml) — use our baked green twin.
    if (item === "greed_crystal") return "prop:worm_deflector_crystal_green";
    if (item === "statue_hand") return "enemy:statue_hand_1";
    if (item === "sun_rock") return "enemy:physics_sun_rock";
    if (item === "darksun_rock") return "enemy:physics_darksun_rock";
    // Kuulokivi: the items_gfx sprite is tiny; use the ui_gfx inventory icon.
    if (item === "musicstone") return "ui_item:musicstone";
    // Chest/utility loot uses these gameplay aliases, not their sprite filenames.
    if (item === "kammi" || item === "safe_haven") return "ui_item:safe_haven";
    if (item === "kuu") return "ui_item:moon";
    if (item === "chaos_die") return "ui_item:die";
    if (item === "shiny_orb") return "ui_item:orb_gold";
    if (item === "greed_orb") return "ui_item:orb_gold_greed";
    if (item === "music_machine") return "prop:music_machine";
    // The Hourglass Chamber synthetic POI — use the hourglass entity sprite.
    if (item === "hourglass") return "enemy:teleport_hourglass";
    return `item:${item}`;
  }

  // Containers — show the chest sprite on the map
  if (poi.type === "chest") {
    // Crystal-Key chests use their own building sprite; regular chests use the
    // generic random-chest icon.
    const variant = (poi as any).chestVariant;
    if (variant === "dark") return "building:chest_dark";
    if (variant === "coral") return "building:chest_light";
    if (variant === "steel") return "building:chest_steel";
    return "item:chest_random";
  }
  if (poi.type === "pacifist_chest") return "item:chest_random";
  if (poi.type === "great_chest") return "item:chest_random_super";
  if (poi.type === "utility_box") return "item:utility_box";
  if (poi.type === "shop") return null;
  if (poi.type === "holy_mountain_shop") return null; // HM shops are shown via their contents
  if (poi.type === "laboratory") return null;
  if (poi.type === "eye_room") return null;

  // Boss types — map to their full creature sprites in the atlas
  // Can be a string, or an array of strings to composite multiple sprite layers (drawn sequentially at 0,0 offset).
  const BOSS_SPRITE_KEYS: Record<string, string | string[]> = {
    alchemist_boss: "enemy:boss_alchemist_boss_alchemist",
    pyramid_boss: "enemy:boss_limbs_body",
    dragon: "enemy:dragon_head",
    boss_wizard: [
      "enemy:boss_wizard_wizard_body",
      "enemy:boss_wizard_wizard_hand",
      "enemy:boss_wizard_wizard_hand",
      "enemy:boss_wizard_wizard_head",
      "enemy:boss_wizard_wizard_helmet",
    ],
    boss_ghost: "enemy:boss_ghost_body",
    friend: "enemy:friend",
    boss_sky: "enemy:boss_sky_boss_sky",
    islandspirit: "enemy:boss_spirit_boss_spirit",
    boss_centipede: "enemy:boss_centipede_body",
    boss_robot: "enemy:boss_robot_body",
    boss_meat: "enemy:boss_meat_body",
    boss_pit: "enemy:boss_pit",
    // Syväolento (Leviathan): no body sprite in the atlas. Its eye (last open
    // frame, baked as enemy:boss_fish_eye_open) IS the boss marker.
    boss_fish: "enemy:boss_fish_eye_open",
    tiny: "enemy:maggot_tiny",
  };
  if (BOSS_SPRITE_KEYS[poi.type]) {
    return BOSS_SPRITE_KEYS[poi.type];
  }

  // Starting loadout (Mina's spawn): show the player character sprite as the
  // marker instead of nothing. Its contents (wands/flask) are unwrapped and
  // rendered separately above the player.
  if (poi.type === "starting_loadout") {
    return "enemy:player";
  }

  // Enemy/prop spawn containers — don't render the container itself, only inner items
  if (poi.type === "enemies" || poi.type === "props") {
    return null;
  }

  // Individual entity from an enemy spawn — map to atlas enemy sprite
  if (poi.type === "entity" && (poi as any).entity) {
    const entityName = String((poi as any).entity).toLowerCase();
    const key = `enemy:${entityName}`;
    if (atlas && atlas[key]) return key;
    // Older saved generations can retain XML paths. Prefer an exact atlas
    // key when available so existing variant sprites keep their identity.
    return `enemy:${entityName.replace(/\.xml$/, '').split('/').pop()}`;
  }

  // Wand altars / special wand sources — also skip base icons
  if (poi.type === "wand_altar" || poi.type === "snowy_room" || poi.type === "robot_egg") {
    return null;
  }

  return null;
}

// ─── Build marker data ──────────────────────────────────────────────────────

// ─── Marker Y-offset overrides ─────────────────────────────────────────────
// Some sprites need to be lifted up so they don't half-bury into the ground
// or the container they spawn on. Lookup is by atlas sprite key (the same
// key returned by getSpriteKey).
//
// 1. Exact match in MARKER_Y_OFFSET wins
// 2. Otherwise the first matching prefix in MARKER_Y_OFFSET_PREFIXES wins
// 3. Default is 0 (no shift)
//
// Negative numbers move the sprite UP. Coordinates are in OSD viewport units,
// which match world pixels at 1:1 — so -5 is "up by 5 in-game pixels".

const MARKER_Y_OFFSET: Record<string, number> = {
  // Hearts already include their visual stem in the sprite — no shift.
  "item:heart": 0,
  "item:heart_extrahp": 0,
  "item:heart_extrahp_evil": 0,
  // Emerald Tablets sink into the floor at the orb-relative spawn point; lift
  // them so the sprite sits on the surface.
  "item:emerald_tablet": -30,
};

const MARKER_Y_OFFSET_PREFIXES: Array<{ prefix: string; offset: number }> = [
  // Wands need the most lift so they look held above the ground/altar.
  { prefix: "wand:", offset: -5 },
  // Items in pouches/potions/etc rest on a surface — slight lift.
  { prefix: "item:potion", offset: -3 },
  { prefix: "item:pouch", offset: -3 },
  { prefix: "item:bomb", offset: -3 },
  { prefix: "item:goldnugget", offset: -3 },
  // Generic item fallback (covers torch, broken_wand, jar, perk, egg, etc).
  { prefix: "item:", offset: -3 },
];

function resolveMarkerYOffset(spriteKey: string): number {
  if (MARKER_Y_OFFSET[spriteKey] !== undefined) return MARKER_Y_OFFSET[spriteKey];
  for (const { prefix, offset } of MARKER_Y_OFFSET_PREFIXES) {
    if (spriteKey.startsWith(prefix)) return offset;
  }
  return 0;
}

function addMarkerItem(
  items: MarkerItem[],
  poi: POI,
  pw: number,
  worldCenter: number,
  atlas: Record<string, AtlasEntry>,
): void {
  const keyRaw = getSpriteKey(poi, atlas);
  if (!keyRaw) return;
  const rootKey = Array.isArray(keyRaw) ? keyRaw[0] : keyRaw;
  if (!atlas[rootKey]) return;

  const entry = atlas[rootKey];
  const frame = FIRST_FRAME_SIZE[rootKey];
  const yOffset = resolveMarkerYOffset(rootKey);
  items.push({
    poi,
    pw,
    spriteKey: keyRaw,
    osdX: poi.x,
    osdY: poi.y + yOffset,
    w: frame ? frame.w : entry.w,
    h: frame ? frame.h : entry.h,
  });
}

/**
 * Add an invisible, clickable hit-area for a POI that is already painted into
 * the baked background (e.g. the Gate Guardian, whose sprite is captured when
 * the world background is rendered). spriteKey is empty so the marker renderer
 * skips drawing it, but it still lands in the Flatbush click index.
 */
function addClickOnlyMarker(items: MarkerItem[], poi: POI, pw: number, w = 64, h = 64): void {
  items.push({
    poi,
    pw,
    spriteKey: "",
    osdX: poi.x,
    osdY: poi.y,
    w,
    h,
  });
}

/** Boss container types whose drops should be offset to avoid overlapping the boss sprite. */
const BOSS_DROP_TYPES = new Set([
  "triangle_boss",
  "alchemist_boss",
  "pyramid_boss",
  "dragon",
  "boss_wizard",
  "boss_ghost",
  "boss_sky",
  "islandspirit",
  "boss_centipede",
  "boss_robot",
  "boss_meat",
  "boss_pit",
  "boss_fish",
  "tiny",
]);

/** Enemy/prop spawn containers: spread inner items to avoid overlap. */
const ENEMY_SPAWN_TYPES = new Set(["enemies", "props"]);

function isEntity(poi: POI, entity: string): boolean {
  return poi.type === 'entity' && canonicalEntityId(poi.entity || '') === entity;
}

/** ghost_crystal.lua creates one Houre immediately, not when broken. Draw it
 * beside its crystal even when Telescope only emits the crystal. The display
 * projection replaces surplus ghost siblings in that same spawn group only;
 * independently generated Houres and the original generation remain intact. */
function addCrystalHoure(items: MarkerItem[], crystal: POI, pw: number,
  worldCenter: number, atlas: Record<string, AtlasEntry>): void {
  addMarkerItem(items, {
    type: 'entity', entity: 'ghost',
    id: crystal.id ? `${crystal.id}_houre` : undefined,
    biome: crystal.biome, isHorde: true,
    x: crystal.x + 20, y: crystal.y,
  }, pw, worldCenter, atlas);
}

async function prepareMarkerIndex(bounds: Float64Array) {
  // Small overlays cost less to sort locally than to start a worker.
  if (bounds.length >= 4096 * 4 && typeof Worker !== 'undefined') {
    let worker: Worker | undefined;
    try {
      worker = new MarkerIndexWorker();
      const active = worker;
      return await new Promise<ReturnType<typeof indexMarkerBounds>>((resolve, reject) => {
        active.onmessage = event => resolve(event.data);
        active.onerror = active.onmessageerror = () => reject(new Error('Marker index worker unavailable'));
        // Keep the flat rectangle list for browsers that fail to start the worker.
        active.postMessage(bounds);
      });
    } catch { /* Build the same index locally if workers are unavailable. */ }
    finally { worker?.terminate(); }
  }
  return indexMarkerBounds(bounds);
}

export async function buildMarkerData(result: GenerationResult): Promise<MarkerData> {
  const [spritesheet, atlas] = await Promise.all([loadSpritesheet(), loadAtlas()]);

  const { poisByPW, worldCenter } = result;
  const items: MarkerItem[] = [];
  const skipCreatures = isSkipCreatures();
  const checkpoint = createGenerationCheckpoint(undefined, yieldMapTask);

  for (const [pwKey, pois] of Object.entries(poisByPW)) {
    const [pwStr] = pwKey.split(",");
    const pw = parseInt(pwStr);

    for (const poi of pois) {
      const pause = checkpoint();
      if (pause) await pause;
      // "Don't add creatures" toggle: skip enemy/prop spawn containers and
      // their unwrapped contents entirely.
      if (skipCreatures && (poi.type === "enemies" || poi.type === "props")) continue;

      // Add the POI itself as a marker
      if (poi.type === "triangle_boss" || (poi as any).clickOnly) {
        // Gate Guardian / lake-hut book etc. are already painted into the baked
        // background — add only an invisible click target so the card opens on
        // map click.
        addClickOnlyMarker(items, poi, pw);
      } else {
        addMarkerItem(items, poi, pw, worldCenter, atlas);
        if (!skipCreatures && isEntity(poi, 'ghost_crystal'))
          addCrystalHoure(items, poi, pw, worldCenter, atlas);
      }

      // Unwrap container contents as separate markers (except chest types which just show the chest icon)
      if (CONTAINER_TYPES.has(poi.type) && !CHEST_ONLY_TYPES.has(poi.type) && poi.items && Array.isArray(poi.items)) {
        const siblings = poi.items.filter((i: any) => !i.ignore);
        const hasCrystal = siblings.some((item: POI) => isEntity(item, 'ghost_crystal'));
        const innerItems = hasCrystal ? siblings.filter((item: POI) => !isEntity(item, 'ghost')) : siblings;
        const count = innerItems.length;
        const isBoss = BOSS_DROP_TYPES.has(poi.type);
        for (let ci = 0; ci < count; ci++) {
          const innerItem = innerItems[ci];
          if (isEntity(innerItem, 'ghost_crystal')) {
            const crystal = { ...innerItem, biome: innerItem.biome || poi.biome,
              x: Number.isFinite(innerItem.x) ? innerItem.x : poi.x,
              y: Number.isFinite(innerItem.y) ? innerItem.y : poi.y };
            addMarkerItem(items, crystal, pw, worldCenter, atlas);
            if (!skipCreatures) addCrystalHoure(items, crystal, pw, worldCenter, atlas);
          } else if (isBoss) {
            // Boss drops: spread horizontally + push down below the boss sprite.
            // Drops may omit their own x/y (most hardcoded boss drops do), so
            // anchor to the boss POI's position. Without this the offset math
            // yields NaN coords, which makes the marker's bbox match EVERY
            // click query (drop card opens on empty map clicks).
            const baseX = Number.isFinite(innerItem.x) ? innerItem.x : poi.x;
            const baseY = Number.isFinite(innerItem.y) ? innerItem.y : poi.y;
            const pushDown = poi.type === "triangle_boss" ? 70 : 50;
            const offsetPoi =
              count > 1
                ? { ...innerItem, x: baseX + (ci - (count - 1) / 2) * 20, y: baseY + pushDown }
                : { ...innerItem, x: baseX, y: baseY + pushDown };
            addMarkerItem(items, offsetPoi, pw, worldCenter, atlas);
          } else if (poi.type === "starting_loadout") {
            // Mina's loadout: spread horizontally, lifted above the player
            // sprite and nudged right so all three items stay clear of Mina.
            // Daily potion x/y are RNG inputs (0,0), not its display position.
            const offsetPoi =
              count > 1
                ? { ...innerItem, x: poi.x + (ci - (count - 1) / 2) * 18 + 6, y: poi.y - 51 }
                : { ...innerItem, x: poi.x + 6, y: poi.y - 51 };
            addMarkerItem(items, offsetPoi, pw, worldCenter, atlas);
          } else if (ENEMY_SPAWN_TYPES.has(poi.type)) {
            // Enemy spawns: spread items in a small circle around the spawn point
            // to avoid overlap when multiple creatures share the same position
            const angle = (ci / count) * 2 * Math.PI;
            const radius = count > 1 ? 12 : 0;
            const offsetPoi = {
              ...innerItem,
              isHorde: true, // tag for tooltip display
              biome: innerItem.biome || poi.biome, // propagate biome from parent
              x: innerItem.x + Math.cos(angle) * radius,
              y: innerItem.y + Math.sin(angle) * radius,
            };
            addMarkerItem(items, offsetPoi, pw, worldCenter, atlas);
          } else {
            addMarkerItem(items, innerItem, pw, worldCenter, atlas);
          }
        }
      }
    }
  }

  items.push(...createPortalCardMarkers(result, items));

  // Fixed pillar places (Mountain Altar, The Tower, Moon, ...) have no
  // generated POI and no sprite — the structure is painted into the baked
  // background. Add invisible click targets so their card can be (re)opened
  // by clicking the spot, not only via a pillar link or search. Ids match
  // unifiedsearch's synthetic search POIs so openTooltipForPOI resolves both
  // paths to the same marker.
  for (const p of PILLAR_PLACES) {
    addClickOnlyMarker(
      items,
      {
        id: `d-pillar-place-${p.key.replace(",", "_")}`,
        type: "pillar_place",
        name: p.label,
        labelKey: p.labelKey,
        labelNameKey: p.labelNameKey,
        wiki: p.wiki,
        x: p.x,
        y: p.y,
        pw: 0,
      } as any,
      0,
    );
  }

  // Spell cards extend 19px above their entity and only 1px below it; their
  // click bounds need the card hotspot rather than a centred rectangle.
  const bounds = new Float64Array(items.length * 4);
  for (const [i, item] of items.entries()) {
    const pause = checkpoint();
    if (pause) await pause;
    const key = Array.isArray(item.spriteKey) ? item.spriteKey[0] : item.spriteKey;
    const sprite = key?.startsWith('spell:card/') ? atlas[key] : undefined;
    const left = item.osdX - (sprite?.ox ?? item.w / 2);
    const top = item.osdY - (sprite?.oy ?? item.h / 2);
    bounds[i * 4] = left;
    bounds[i * 4 + 1] = top;
    bounds[i * 4 + 2] = left + item.w;
    bounds[i * 4 + 3] = top + item.h;
  }
  // Atlas revisions, optional overlays and order can all change the hit targets.
  // Fingerprint the exact rectangles before reusing their world-space index.
  let part = "markers";
  if (result.worldCacheKey && globalThis.crypto?.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bounds.buffer));
    part += "/" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  }
  const { data, originX, originY, bboxWidth, bboxHeight } = await preparedWorldPart(
    part === "markers" ? undefined : result.worldCacheKey, part, () => prepareMarkerIndex(bounds));
  const index = Flatbush.from(data);

  console.log(
    `[POISpatialIndex] Built index with ${items.length} markers, bbox: (${Math.round(originX)},${Math.round(originY)}) ${Math.round(bboxWidth)}x${Math.round(bboxHeight)}`,
  );
  return { index, spritesheet, atlas, items, originX, originY, bboxWidth, bboxHeight };
}

/**
 * Native (unscaled) pixel size of a sprite in the atlas, so callers can display
 * it at an integer multiple (×2, ×3) for crisp nearest-neighbour scaling.
 * Returns null if the atlas isn't loaded or the key is missing.
 */
export function getSpriteNativeSize(keyRaw: string | string[]): { w: number; h: number } | null {
  if (!cachedAtlas) return null;
  const key = Array.isArray(keyRaw) ? keyRaw[0] : keyRaw;
  const resolved = applySpoilerFree(key, cachedAtlas);
  const e = cachedAtlas[resolved] || cachedAtlas[key];
  if (!e) return null;
  const frame = FIRST_FRAME_SIZE[resolved] || FIRST_FRAME_SIZE[key];
  return { w: frame ? frame.w : e.w, h: frame ? frame.h : e.h };
}

/**
 * Draw a sprite (or array of sprite layers) from the atlas directly onto a canvas element.
 * Synchronous — no blob URL creation needed.
 * Returns the canvas, or null if all sprite keys are missing.
 */
export function drawSpriteToCanvas(
  keyRaw: string | string[],
  displayW: number,
  displayH: number,
): HTMLCanvasElement | null {
  if (!cachedSpritesheet || !cachedAtlas) return null;
  const keys = Array.isArray(keyRaw) ? keyRaw : [keyRaw];
  let canvas: HTMLCanvasElement | null = null;
  let ctx: CanvasRenderingContext2D | null = null;
  let rootScale = 1;
  let rootCenterX = displayW / 2;
  let rootCenterY = displayH / 2;

  for (const key of keys) {
    const resolvedKey = applySpoilerFree(key, cachedAtlas);
    const entry = cachedAtlas[resolvedKey];
    if (!entry) continue;

    if (!canvas || !ctx) {
      canvas = document.createElement("canvas");
      canvas.width = displayW;
      canvas.height = displayH;
      canvas.style.imageRendering = "pixelated";
      ctx = canvas.getContext("2d")!;
      ctx.imageSmoothingEnabled = false;

      // Determine root dimensions to anchor the piece origins
      const rootResolved = applySpoilerFree(keys[0], cachedAtlas);
      const rootEntry = cachedAtlas[rootResolved] || entry; // fallback to current if 0 is missing
      const rootFrame = FIRST_FRAME_SIZE[keys[0]];
      const rootW = rootFrame ? rootFrame.w : rootEntry.w;
      const rootH = rootFrame ? rootFrame.h : rootEntry.h;
      rootScale = Math.min(displayW / rootW, displayH / rootH, 1);

      const r_ox = rootEntry.ox ?? rootW / 2;
      const r_oy = rootEntry.oy ?? rootH / 2;
      // We want root's origin to be perfectly centered, adjusted for its size taking up space
      const rootDrawW = rootW * rootScale;
      const rootDrawH = rootH * rootScale;
      rootCenterX = (displayW - rootDrawW) / 2 + r_ox * rootScale;
      rootCenterY = (displayH - rootDrawH) / 2 + r_oy * rootScale;
    }

    const frame = FIRST_FRAME_SIZE[key];
    const srcW = frame ? frame.w : entry.w;
    const srcH = frame ? frame.h : entry.h;
    const l_ox = entry.ox ?? srcW / 2;
    const l_oy = entry.oy ?? srcH / 2;

    const drawW = srcW * rootScale;
    const drawH = srcH * rootScale;
    const drawX = rootCenterX - l_ox * rootScale;
    const drawY = rootCenterY - l_oy * rootScale;

    ctx.drawImage(cachedSpritesheet, entry.x, entry.y, srcW, srcH, drawX, drawY, drawW, drawH);
  }

  return canvas;
}

/**
 * Get the sprite's hotspot offset as pixel values relative to the displayed size.
 * Returns { dx, dy } — CSS translate values to shift the sprite so the hotspot
 * aligns with the entity position. If no offset data, returns center offset.
 */
export function getSpriteOffset(
  keyRaw: string | string[],
  displayW: number,
  displayH: number,
): { dx: number; dy: number } {
  if (!cachedAtlas) return { dx: -displayW / 2, dy: -displayH / 2 };
  const key = Array.isArray(keyRaw) ? keyRaw[0] : keyRaw; // use root body component for offsets
  const resolvedKey = applySpoilerFree(key, cachedAtlas);
  const entry = cachedAtlas[resolvedKey];
  if (!entry) return { dx: -displayW / 2, dy: -displayH / 2 };
  const srcW = entry.w || 1;
  const srcH = entry.h || 1;
  const ox = entry.ox ?? srcW / 2;
  const oy = entry.oy ?? srcH / 2;
  // Scale offsets to display size
  return { dx: -(ox / srcW) * displayW, dy: -(oy / srcH) * displayH };
}

export function getAtlas(): Record<string, AtlasEntry> | null {
  return cachedAtlas;
}

export function getSpritesheet(): HTMLImageElement | null {
  return cachedSpritesheet;
}

export async function loadSpritesheetAndAtlas(): Promise<{
  spritesheet: HTMLImageElement;
  atlas: Record<string, AtlasEntry>;
}> {
  const [spritesheet, atlas] = await Promise.all([loadSpritesheet(), loadAtlas()]);
  return { spritesheet, atlas };
}

export { getSpriteKey, resolveSpellKey, CONTAINER_TYPES, CHEST_ONLY_TYPES };
