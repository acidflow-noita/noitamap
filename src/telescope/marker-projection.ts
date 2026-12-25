import type { POI } from './telescope-adapter';
import { CONTAINER_TYPES, CHEST_ONLY_TYPES } from './poi-containers';
import { getMimicSpriteKey } from './poi-mimics';
import { canonicalEntityId } from './entity-canonical';
import spells from '../data/spells.json';
import { PILLAR_PLACES } from '../data/pillars';
import { createPortalCardMarkers, portalTargets } from '../portals/card-data';
import type { PortalPlacement, PortalSeed } from '../portals/placements';
import { indexMarkerBounds } from './marker-bounds';
import { preparedWorldPart } from './prepared-world-cache';
import { settledTempleSpell } from './temple-shop-shelves';
import { settledLooseSpell, settledRoomSpell } from './settled-spells';
import { PACIFIST_SHELF } from './temple-objects';
import { LEGACY_WAND_OFFSET, wandGripOffset, type WandPositionSource } from './wand-position';

export interface AtlasEntry {
  x: number;
  y: number;
  w: number;
  h: number;
  /** Original atlas pixels and the physics material declared by the entity. */
  physics?: { source: string; material: string; normalMapped: boolean };
  /** Base64 occupancy mask for a complete creature, one bit per 4×4 pixels. */
  multipart?: string;
  /** First baked decoration revision containing this complete sprite. */
  multipartVersion?: number;
  /** Opaque 20×20 trap-frame stencil and its one fixed pigment cell. */
  trap?: readonly (string | number)[];
  /** Old hotspot followed by opaque x,y,width spans for earlier Daily tiles. */
  priorBody?: string;
  /** Reach, limb count, walker count and guaranteed first-tick clearing radius. */
  lukki?: readonly number[];
  /** Offset from the original, link-stable room POI to the posed body. */
  room?: readonly number[];
  /** Sprite offset X (hotspot X from left edge) */
  ox?: number;
  /** Sprite offset Y (hotspot Y from top edge) */
  oy?: number;
}

/** Optional rectangles in layer, x, y, width, height order and signed x,y
 * shifts for each limb. Structured clone retains both in workers and IDB. */
export type MarkerLayers = string[] & { visibleRects?: Uint8Array; legOffsets?: Int8Array; mount?: Uint16Array };

export interface MarkerItem {
  poi: POI;
  pw: number;
  spriteKey: string | MarkerLayers;
  osdX: number;
  osdY: number;
  w: number;
  h: number;
}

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
export function resolveSpellKey(spellId: string): string {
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

export function getSpriteKey(poi: POI, atlas?: Record<string, AtlasEntry>): string | string[] | null {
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
    if (item === "perk_reroll") return "building:perk_reroll";
    if (item === "temple_statue_01" || item === "temple_statue_02") return "prop:" + item;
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
  const BOSS_SPRITE_KEYS: Record<string, string> = {
    alchemist_boss: "enemy:boss_alchemist_boss_alchemist",
    pyramid_boss: "enemy:boss_limbs",
    dragon: "enemy:boss_dragon",
    boss_wizard: "enemy:boss_wizard",
    boss_ghost: "enemy:boss_ghost",
    friend: "enemy:friend",
    boss_sky: "enemy:boss_sky_boss_sky",
    islandspirit: "enemy:boss_spirit_boss_spirit",
    boss_centipede: "enemy:boss_centipede",
    boss_robot: "enemy:boss_robot",
    boss_meat: "enemy:boss_meat",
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
  // Keep the existing pose for custom wands, rewards and the loadout.
  { prefix: "wand:", offset: LEGACY_WAND_OFFSET },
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
  keyRaw = getSpriteKey(poi, atlas),
  wandSource?: WandPositionSource,
  origins?: WeakMap<POI, POI>,
): void {
  if (!keyRaw) return;
  const rootKey = Array.isArray(keyRaw) ? keyRaw[0] : keyRaw;
  if (!atlas[rootKey]) return;

  const entry = atlas[rootKey];
  const frame = FIRST_FRAME_SIZE[rootKey];
  let xOffset = 0;
  let yOffset = resolveMarkerYOffset(rootKey);
  if (poi.type === 'pacifist_chest') {
    yOffset = PACIFIST_SHELF - entry.h + (entry.oy ?? entry.h / 2);
  } else if (poi.templeObject) {
    // Entity offsets in the room differ from their inventory atlas anchors.
    const statue = poi.item === 'temple_statue_01' || poi.item === 'temple_statue_02';
    const machine = poi.item === 'perk_reroll';
    xOffset = (entry.ox ?? entry.w / 2) - (statue ? 11 : machine ? 10 : 9);
    yOffset = (entry.oy ?? entry.h / 2) - (statue ? 29 : machine ? 39 : 18);
  }
  if (wandSource) {
    const offset = wandGripOffset(poi, rootKey, entry.h);
    if (offset !== undefined && offset !== yOffset) {
      // Retain the raw inventory coordinates and ID. Only the displayed
      // marker needs to know which old Daily pixels it replaces.
      const displayed = { ...poi, wandPositionSource: wandSource };
      origins?.set(displayed, poi);
      poi = displayed;
      yOffset = offset;
    }
  }
  // A group spawn may have a fractional offset. Lukki contact and clipping
  // use whole world pixels, so index and draw the pose on that same grid.
  const x = poi.x + xOffset + (entry.room?.[0] ?? 0);
  const y = poi.y + yOffset + (entry.room?.[1] ?? 0);
  items.push({
    poi,
    pw,
    spriteKey: keyRaw,
    osdX: entry.lukki ? Math.round(x) : x,
    osdY: entry.lukki ? Math.round(y) : y,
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

// The common enemy container has no marker of its own. Preserve its slot,
// the order of children, and the unrounded coordinates used for horde offsets.
// Custom fields and other POI types continue through normal structured cloning.
export type MarkerBatch = POI[] | { raw: POI[]; names: string[]; rows: Float64Array };

function canPackEnemies(poi: POI): poi is POI & { biome: string } {
  if (poi.type !== 'enemies' || typeof poi.x !== 'number' || typeof poi.y !== 'number' ||
      typeof poi.biome !== 'string' || !Array.isArray(poi.items)) return false;
  const fields = Object.keys(poi).length;
  if (fields !== 5 && !(fields === 8 && typeof poi.originalBiome === 'string' &&
      typeof poi.originalX === 'number' && typeof poi.originalY === 'number')) return false;
  for (const child of poi.items) {
    if (child?.type !== 'entity' || typeof child.entity !== 'string' ||
        typeof child.x !== 'number' || typeof child.y !== 'number' || Object.keys(child).length !== 4) return false;
  }
  return true;
}

export function packMarkerBatch(batch: POI[]): MarkerBatch {
  const raw = new Array<POI>(batch.length), rows: number[] = [];
  const names: string[] = [], ids = new Map<string, number>();
  const intern = (value: string) => {
    let id = ids.get(value);
    if (id === undefined) { id = names.length; names.push(value); ids.set(value, id); }
    return id;
  };
  for (let i = 0; i < batch.length; i++) {
    const poi = batch[i];
    if (!canPackEnemies(poi)) { raw[i] = poi; continue; }
    rows.push(i, poi.x, poi.y, intern(poi.biome), poi.items.length);
    if (poi.originalBiome === undefined) rows.push(-1);
    else rows.push(intern(poi.originalBiome), poi.originalX, poi.originalY);
    for (const item of poi.items) rows.push(intern(item.entity), item.x, item.y);
  }
  return rows.length ? { raw, names, rows: new Float64Array(rows) } : batch;
}

export function unpackMarkerBatch(batch: MarkerBatch): POI[] {
  if (Array.isArray(batch)) return batch;
  const { raw, names, rows } = batch;
  for (let i = 0; i < rows.length;) {
    const index = rows[i++], x = rows[i++], y = rows[i++], biome = names[rows[i++]];
    const items = new Array<POI>(rows[i++]), original = rows[i++];
    const poi: POI = { type: 'enemies', items, x, y, biome };
    if (original >= 0) {
      poi.originalBiome = names[original];
      poi.originalX = rows[i++];
      poi.originalY = rows[i++];
    }
    for (let j = 0; j < items.length; j++)
      items[j] = { type: 'entity', entity: names[rows[i++]], x: rows[i++], y: rows[i++] };
    raw[index] = poi;
  }
  return raw;
}

/** One zero-position template per packed species. This shares all the usual
 * sprite resolution, native frame sizes and vertical offset rules. */
export function memberTemplate(entity: string, atlas: Record<string, AtlasEntry>) {
  const output: MarkerItem[] = [];
  addMarkerItem(output, { type: 'entity', entity, x: 0, y: 0 }, 0, 0, atlas);
  return output[0];
}

export async function projectMarkerGroup(pois: POI[], pw: number, worldCenter: number, atlas: Record<string, AtlasEntry>,
  skipCreatures: boolean, checkpoint?: () => Promise<void> | undefined, origins?: WeakMap<POI, POI>,
  packed?: (index: number, pending: MarkerItem[]) => void): Promise<MarkerItem[]> {
  const items: MarkerItem[] = [];
  // Many spawn containers refer to the same species. Its canonical id and
  // sprite depend only on the raw entity name and this projection's atlas.
  const entities = new Map<string, { id: string; key: ReturnType<typeof getSpriteKey> }>();
  const entity = (item: POI) => {
    if (item.type !== 'entity') return;
    let record = entities.get(item.entity);
    if (!record) {
      record = { id: canonicalEntityId(item.entity || ''), key: getSpriteKey(item, atlas) };
      entities.set(item.entity, record);
    }
    return record;
  };
  for (let index = 0; index < pois.length; index++) {
    const poi = pois[index];
    const pause = checkpoint?.();
    if (pause) await pause;
    if (packed && !Object.hasOwn(pois, index)) {
      if (!skipCreatures) packed(index, items);
      continue;
    }
    // "Don't add creatures" toggle: skip enemy/prop spawn containers and
    // their unwrapped contents entirely.
    if (skipCreatures && (poi.type === "enemies" || poi.type === "props")) continue;

    // Add the POI itself as a marker
    if (poi.type === "triangle_boss" || (poi as any).clickOnly) {
      // Gate Guardian / lake-hut book etc. are already painted into the baked
      // background — add only an invisible click target so the card opens on
      // map click.
      if (poi.type === 'eye_message') addClickOnlyMarker(items, poi, pw, poi.width, poi.height);
      else addClickOnlyMarker(items, poi, pw);
    } else if (poi.type === 'wand') {
      addMarkerItem(items, poi, pw, worldCenter, atlas, undefined, 'world', origins);
    } else if (poi.type === 'item' && poi.item === 'spell') {
      const placed = settledLooseSpell(poi);
      if (placed !== poi) origins?.set(placed, poi);
      addMarkerItem(items, placed, pw, worldCenter, atlas);
    } else if (!ENEMY_SPAWN_TYPES.has(poi.type)) {
      addMarkerItem(items, poi, pw, worldCenter, atlas);
      if (!skipCreatures && entity(poi)?.id === 'ghost_crystal')
        addCrystalHoure(items, poi, pw, worldCenter, atlas);
    }

    // Unwrap container contents as separate markers (except chest types which just show the chest icon)
    if (CONTAINER_TYPES.has(poi.type) && !CHEST_ONLY_TYPES.has(poi.type) && poi.items && Array.isArray(poi.items)) {
      const siblings = poi.items.length === 1 && poi.items[0] && !poi.items[0].ignore
        ? poi.items : poi.items.filter((i: any) => !i.ignore);
      const hasCrystal = siblings.length > 1 && siblings.some((item: POI) => entity(item)?.id === 'ghost_crystal');
      const innerItems = hasCrystal ? siblings.filter((item: POI) => entity(item)?.id !== 'ghost') : siblings;
      const count = innerItems.length;
      const isBoss = BOSS_DROP_TYPES.has(poi.type);
      for (let ci = 0; ci < count; ci++) {
        const innerItem = innerItems[ci];
        const species = entity(innerItem);
        if (species?.id === 'ghost_crystal') {
          const crystal = { ...innerItem, biome: innerItem.biome || poi.biome,
            x: Number.isFinite(innerItem.x) ? innerItem.x : poi.x,
            y: Number.isFinite(innerItem.y) ? innerItem.y : poi.y };
          origins?.set(crystal, innerItem);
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
          // Pit tentacles reach 60 px below the eye. Allow for the wand's
          // 5 px lift, 15 px half-height and the picker's 20 px hit padding.
          const pushDown = poi.type === "boss_pit" ? 105 : poi.type === "triangle_boss" ? 70 : 50;
          const offsetPoi =
            count > 1
              ? { ...innerItem, x: baseX + (ci - (count - 1) / 2) * 20, y: baseY + pushDown }
              : { ...innerItem, x: baseX, y: baseY + pushDown };
          origins?.set(offsetPoi, innerItem);
          addMarkerItem(items, offsetPoi, pw, worldCenter, atlas);
        } else if (innerItem.type === 'wand' && (poi.type === 'holy_mountain_shop' || poi.type === 'wand_altar')) {
          const source = poi.type === 'holy_mountain_shop' ? 'shop' : 'world';
          addMarkerItem(items, innerItem, pw, worldCenter, atlas, undefined, source, origins);
        } else if (innerItem.item === 'spell' && (poi.type === 'holy_mountain_shop' ||
          poi.type === 'shop' || poi.type === 'eye_room')) {
          const settled = poi.type === 'holy_mountain_shop'
            ? settledTempleSpell(poi, innerItem) : settledRoomSpell(poi, innerItem);
          origins?.set(settled, innerItem);
          addMarkerItem(items, settled, pw, worldCenter, atlas);
        } else if (poi.type === "starting_loadout") {
          // Mina's loadout: spread horizontally, lifted above the player
          // sprite and nudged right so all three items stay clear of Mina.
          // Daily potion x/y are RNG inputs (0,0), not its display position.
          const offsetPoi =
            count > 1
              ? { ...innerItem, x: poi.x + (ci - (count - 1) / 2) * 18 + 6, y: poi.y - 51 }
              : { ...innerItem, x: poi.x + 6, y: poi.y - 51 };
          origins?.set(offsetPoi, innerItem);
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
          origins?.set(offsetPoi, innerItem);
          addMarkerItem(items, offsetPoi, pw, worldCenter, atlas, species?.key);
        } else {
          addMarkerItem(items, innerItem, pw, worldCenter, atlas);
        }
      }
    }
  }
  return items;
}

export function fixedMarkers(seed: PortalSeed, portals: PortalPlacement[], existing: MarkerItem[],
  known?: readonly Pick<MarkerItem, 'osdX' | 'osdY'>[]) {
  const items = known ? portalTargets(seed, portals, known) : createPortalCardMarkers(seed, existing, portals);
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

  return items;
}

/** Creature frames can extend far to one side of their spawn. Keep existing
 * centered hit boxes for ordinary inventory icons. */
export function markerAnchor(key: string, atlas: Record<string, AtlasEntry>) {
  const entry = atlas[key];
  return entry?.multipart || key?.startsWith('spell:card/') ||
    key === 'item:heart' || key === 'item:spell_refresh' ? entry : undefined;
}

const masks = new WeakMap<AtlasEntry, string>();

/** A leg can reach over a hundred pixels away from the spawn. Restrict
 * hits to occupied cells and their immediate neighbours, including thin tips. */
export function touchesMarker(item: MarkerItem, atlas: Record<string, AtlasEntry>, x: number, y: number, padding = 20) {
  const entry = atlas[Array.isArray(item.spriteKey) ? item.spriteKey[0] : item.spriteKey];
  if (entry && !entry.multipart && item.poi.isHorde) {
    const u = x - item.osdX + (entry.ox ?? item.w / 2), v = y - item.osdY + (entry.oy ?? item.h / 2);
    return u >= -padding && u < item.w + padding && v >= -padding && v < item.h + padding;
  }
  if (!entry?.multipart) return true;
  if (entry.lukki && Array.isArray(item.spriteKey)) {
    const cuts = item.spriteKey.visibleRects;
    const shifts = item.spriteKey.legOffsets;
    if (cuts) {
      for (let i = 0; i < cuts.length; i += 5) {
        const part = atlas[item.spriteKey[cuts[i]]];
        const dx = x - item.osdX - (shifts?.[2 * (cuts[i] - 1)] ?? 0);
        const dy = y - item.osdY - (shifts?.[2 * (cuts[i] - 1) + 1] ?? 0);
        const u = dx + part.ox! - cuts[i + 1], v = dy + part.oy! - cuts[i + 2];
        if (u >= -1 && v >= -1 && u < cuts[i + 3] + 1 && v < cuts[i + 4] + 1 && hitPart(part, dx, dy)) return true;
      }
      return false;
    }
    for (let i = 1; i < item.spriteKey.length; i++) {
      const part = atlas[item.spriteKey[i]];
      if (part?.multipart && hitPart(part, x - item.osdX - (shifts?.[2 * i - 2] ?? 0),
        y - item.osdY - (shifts?.[2 * i - 1] ?? 0))) return true;
    }
    return false;
  }
  return hitPart(entry, x - item.osdX, y - item.osdY);
}

function hitPart(entry: AtlasEntry, x: number, y: number) {
  const u = Math.floor((x + (entry.ox ?? entry.w / 2)) / 4);
  const v = Math.floor((y + (entry.oy ?? entry.h / 2)) / 4);
  const width = Math.ceil(entry.w / 4), height = Math.ceil(entry.h / 4);
  let bits = masks.get(entry);
  if (!bits) masks.set(entry, bits = atob(entry.multipart!));
  for (let row = Math.max(v - 1, 0); row <= Math.min(v + 1, height - 1); row++) {
    for (let column = Math.max(u - 1, 0); column <= Math.min(u + 1, width - 1); column++) {
      const bit = row * width + column;
      if (bits.charCodeAt(bit >> 3) & (1 << (bit & 7))) return true;
    }
  }
  return false;
}

export async function prepareMarkerBounds(items: MarkerItem[], atlas: Record<string, AtlasEntry>, worldCacheKey?: string,
  checkpoint?: () => Promise<void> | undefined) {
  // Spell cards extend 19px above their entity and only 1px below it; their
  // click bounds need the card hotspot rather than a centred rectangle.
  const bounds = new Float64Array(items.length * 4);
  for (const [i, item] of items.entries()) {
    const pause = checkpoint?.();
    if (pause) await pause;
    const key = Array.isArray(item.spriteKey) ? item.spriteKey[0] : item.spriteKey;
    const sprite = markerAnchor(key, atlas);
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
  if (worldCacheKey && globalThis.crypto?.subtle) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bounds.buffer));
    part += "/" + Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  }
  return preparedWorldPart(
    part === "markers" ? undefined : worldCacheKey, part, async () => indexMarkerBounds(bounds));
}
