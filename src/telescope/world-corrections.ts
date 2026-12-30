import { NollaPrng } from '../worldgen/nolla';
import { nightmareStartPerks } from "./nightmare-start-perks";
import { templePerks } from "./temple-perks";
import { templeCrystals } from "./temple-crystals";
import { scaleStones } from "./scale-stones";
import orbsData from "../data/orbs.json";
import {
  buildPillarSegments,
  makePillarUnlockPredicate,
  makePillarUnlockPredicateFromFlags,
  PILLAR_BASE,
} from "../data/pillars";
import type { GenerateOptions, GenerationResult, PixelScene, POI } from './telescope-adapter';

type SpawnRules = {
  GUN_NAMES: readonly string[];
  getPitBossDrops(seed: number, ng: number, biome: string, x: number, y: number, perks: object): { items: POI[] };
};
type SaveSettings = Pick<GenerateOptions, 'unlocks' | 'pillarFlags'>;
type World = Pick<GenerationResult, 'seed' | 'ngPlus' | 'isNGP' | 'biomeData' | 'worldSize' | 'worldCenter' |
  'parallelWorlds' | 'pixelScenesByPW' | 'poisByPW'> & { gameMode: string; dailySeed: boolean };

/**
 * Telescope spaces the three tower wands (biome solid_wall_tower_10) 100px
 * apart "to make interaction easier". On the map that reads as too wide a
 * spread. Re-center the trio at their mean X and pack them GAP px apart.
 */
function retowerWands(pois: POI[]): void {
  const tower = pois.filter((p: any) => p.type === "wand" && p.biome === "solid_wall_tower_10");
  if (tower.length < 2) return;
  const GAP = 40;
  tower.sort((a, b) => a.x - b.x);
  const mid = (tower[0].x + tower[tower.length - 1].x) / 2;
  const start = mid - (GAP * (tower.length - 1)) / 2;
  tower.forEach((p, i) => {
    p.x = start + i * GAP;
  });
}

export function correctWorldSpawns(combinedPois: POI[], pw: number, world: World, opts: SaveSettings, rules: SpawnRules) {
  const { seed, ngPlus, biomeData, dailySeed, gameMode } = world;
  const perks = {};
  const { GUN_NAMES, getPitBossDrops } = rules;
  if (pw === 0) {
    // Orb index -> unlock key mapping (derived from game entity data).
    // Order matches telescope's addOrb() call order = game's orb_id order.
    const ORB_UNLOCK_KEYS = [
      "sea_lava", // orb_00 - Pyramid
      "crumbling_earth", // orb_01 - Floating Island
      "tentacle", // orb_02 - Vault
      "nuke", // orb_03 - Pyramid (Inside) -- NOTE: telescope places Vault before Pyramid Inside
      "necromancy", // orb_04 - Hell
      "bomb_holy", // orb_05 - Snowcave
      "spiral_shot", // orb_06 - Desert
      "cloud_thunder", // orb_07 - Nuke (location name)
      "firework", // orb_08 - Orb 1
      "exploding_deer", // orb_09 - Orb 2
      "material_cement", // orb_10 - Orb 3
    ];
    if (Array.isArray(biomeData.orbs)) {
      // Daily seed: never mark collected — always show orbs with spells inside
      const unlockSet = !dailySeed && opts.unlocks ? new Set(opts.unlocks) : null;
      for (let i = 0; i < biomeData.orbs.length; i++) {
        const orb = biomeData.orbs[i];
        const unlockKey = ORB_UNLOCK_KEYS[i] || null;
        const collected = unlockSet && unlockKey ? unlockSet.has(unlockKey) : false;
        combinedPois.push({
          ...orb,
          type: "item",
          item: "orb",
          name: orb.name,
          orbIndex: i,
          unlockKey,
          collected,
          x: orb.x * 512 + 256 - 32 * 512,
          y: orb.y * 512 + 256 - 14 * 512,
        });
      }
    }
    // Main-world-only items and bosses. Repeating room bosses are added by
    // completeBossPOIs when each scan has all its placements.
    {
      for (const poi of combinedPois) {
        // Reposition the gourd_room gourd to its real in-world spot (telescope's
        // chunk-center estimate sits too high/left).
        if (poi.type === "item" && (poi as any).item === "gourd" && (poi as any).biome === "gourd_room") {
          poi.x = -16183;
          poi.y = -6272;
        }
        // Paha Silmä (Evil Eye): telescope emits a bare {item:'paha_silma'} with
        // no name. Attach the in-game name key (item_evil_eye -> "Paha Silmä")
        // so the card title and search resolve it instead of showing the raw id.
        if (poi.type === "item" && (poi as any).item === "paha_silma") {
          (poi as any).name = "Paha Silmä";
          (poi as any).nameKey = "item_evil_eye";
        }
      }

      // "A Cunning Contraption" (booktitle_mestari) sits in the mestari_secret
      // room as a standalone world item, NOT a boss drop — own clickable POI.
      combinedPois.push({
        type: "item",
        item: "book",
        nameKey: "booktitle_mestari",
        name: "A Cunning Contraption",
        wiki: "https://noita.wiki.gg/wiki/Books",
        x: 12573,
        y: 15230,
        biome: "mestari_secret",
      } as any);

      // "Alchemist's Note" (booktitle_fisher): the book inside the lake fisher's
      // hut is painted into the baked background, so it needs no sprite on the
      // map — only an invisible click target (clickOnly) that opens its card.
      combinedPois.push({
        type: "item",
        item: "book",
        clickOnly: true,
        nameKey: "booktitle_fisher",
        name: "Alchemist's Note",
        wiki: "https://noita.wiki.gg/wiki/Books",
        description:
          "Here I'm safe. I am safe.\n" +
          "I left the others behind. And I have locked my research so that only those with real understanding can reach it.\n" +
          "I should not worry. As long as I resist the temptation. I will be safe.\n" +
          "I know my limits. Here I am far away from them.\n" +
          "I should not worry.",
        x: -12440,
        y: 200,
        biome: "lake",
      } as any);

      // Add Kivi (Rock Boss)
      combinedPois.push({
        type: "boss_sky",
        name: "Kivi",
        x: 7300,
        y: -4574,
        biome: "boss_sky",
        items: [{ type: "entity", entity: "playerghost", name: "Kummitus" }],
      } as any);

      // Add Tapion Vasalli (Deer Boss)
      combinedPois.push({
        type: "islandspirit",
        name: "Tapion vasalli",
        x: -13676,
        y: 57,
        biome: "lake_island",
        icon: "assets/icons/bosses/deer.png",
        items: [{ type: "item", item: "spell", spell: "MASS_POLYMORPH" }],
      } as any);

      // Add Kolmisilmä (Kolmi)
      combinedPois.push({
        type: "boss_centipede",
        name: "Kolmisilmä",
        x: 3556,
        y: 13026,
        biome: "boss_arena",
        items: [{ type: "entity", entity: "boss_centipede_sampo", name: "Sampo", x: 3555, y: 13050 }],
      } as any);

      // Moon Radar: a fixed-location perk pickup in the "???" room east of the
      // Overgrown Cavern. Flagged not_in_default_perk_pool in telescope's
      // perks.js, so it never appears in a generated Holy Mountain deck and
      // telescope emits no POI for it — add it here at its fixed world spot.
      combinedPois.push({
        type: "item",
        item: "perk",
        perk: "moon_radar",
        x: 16128,
        y: 3332,
        biome: "moon_room",
        fixed: true,
      } as any);

      if (gameMode !== "nightmare") {
        // Add Syväolento (Leviathan / Levi boss). No body sprite exists in the
        // atlas (only eye/orb parts), so the eye (last open frame) IS the boss
        // marker. Placed at the eye's in-world position; clicking it opens the
        // Syväolento card.
        combinedPois.push({
          type: "boss_fish",
          name: "Syväolento",
          x: -13967,
          y: 10029,
          biome: "lake",
          items: [
            { type: "item", item: "full_heal", name: "Full Health Regeneration" },
            { type: "item", item: "great_chest", nameKey: "item_chest_treasure_super", name: "Great Treasure Chest" },
          ],
        } as any);

        // Add Squidward / Pit Boss (Sauvojen tuntija). Telescope computes the two
        // wands (Tier 5 unshuffle + Tier 6); the two spells (Matosade/Worm Rain,
        // Meteorisade/Meteor Rain) and the first-kill Full Health Regeneration are
        // fixed drops, not RNG, so they're appended here. full_heal -> item:heart
        // (the plain, no-extra-HP heart sprite).
        // These are the historical death coordinates used for wand rolls.
        // completeBossPOIs places the group at the seed's orb room afterwards.
        const pitDrops = getPitBossDrops(seed, ngPlus, "orb_room_bridge", 3750, 1100, perks);
        combinedPois.push({
          type: "boss_pit",
          name: "Sauvojen tuntija",
          x: 3750,
          y: 1100,
          biome: "orb_room_bridge",
          items: [
            ...pitDrops.items,
            { type: "item", item: "spell", spell: "WORM_RAIN", x: 3726, y: 1140 },
            { type: "item", item: "spell", spell: "METEOR_RAIN", x: 3774, y: 1140 },
            { type: "item", item: "full_heal", name: "Full Heal (On first kill)", x: 3750, y: 1160 },
          ],
        } as any);
      }

      // Telescope's addStaticPixelScenes already emits the Tiny / Limatoukka
      // (Slime Maggot) drop POI natively (static_spawns.js, type "tiny" at
      // ~14941,16454). It was previously invisible because "tiny" had no sprite
      // / container handling; now that it renders, just tag it with a name for
      // search instead of pushing a second copy.
      for (const p of combinedPois) {
        if (p.type === "tiny" && !(p as any).name) (p as any).name = "Limatoukka";
      }

    }

    // Tower wands (biome solid_wall_tower_10) are spaced 100px apart by
    // telescope to ease interaction. Squeeze them tighter (40px) so the trio
    // reads as one cluster on the map.
    retowerWands(combinedPois);

    // Deduplicate starting_loadout — telescope's addStaticPixelScenes adds
    // one for every (pw,pvt) pair (9 total in non-light mode), but only one
    // makes sense in the rendered map.
    const loadoutPois = combinedPois.filter((p: any) => p.type === "starting_loadout");
    if (loadoutPois.length > 1) {
      combinedPois = combinedPois.filter((p: any) => p.type !== "starting_loadout");
      combinedPois.push(loadoutPois[0]);
    }

  } else {
    combinedPois = combinedPois.filter(p => p.type !== "starting_loadout");
  }
  for (const poi of combinedPois) {
    if (poi.type === "wand" && (!poi.name || poi.name === "Taikasauva")) {
      if (poi.name === "Taikasauva") (poi as any).isTaikasauva = true;
      const prng = new NollaPrng(0);
      prng.SetRandomSeed(seed + ngPlus, poi.x, poi.y);
      const nameIdx = Math.floor(GUN_NAMES.length * prng.Next());
      poi.name = GUN_NAMES[nameIdx];
    }
  }
  if (pw !== 0) retowerWands(combinedPois);
  return combinedPois;
}

/** These corrections run after the local scan, or on the complete set of
 * scans on the main thread. Each one reads only its own horizontal world. */
export function completeWorldPlacements(world: World, opts: SaveSettings, rules: Parameters<typeof templePerks>[5]) {
  const { seed, ngPlus, dailySeed, gameMode, isNGP, worldSize, worldCenter,
    biomeData, parallelWorlds, pixelScenesByPW, poisByPW } = world;
  // Crystal-Key chests + other fixed world-item markers that the public map's
  // static "Items" overlay shows but telescope never emits. One of each per
  // parallel world (same local coords, shifted by the PW stride). Done here in
  // the noitamap adapter (NOT the telescope lib) so it covers both the main
  // world and the worker-generated background PWs. Chest contents are the
  // deterministic first-open spell rewards (Noita's chest_dark.lua /
  // chest_light.lua); repeat-open gives 3 frame-RNG picks which are unknowable.
  if (ngPlus === 0) {
    const fixedItemsMw = worldSize;
    const chestSpells = (ids: string[], x: number, y: number) =>
      ids.map((s, i) => ({ type: "item", item: "spell", spell: s, x: x + i * 12, y }));
    for (const pw of parallelWorlds) {
      const pwKey = `${pw},0`;
      if (!poisByPW[pwKey]) continue;
      const pwOffsetX = pw * fixedItemsMw * 512;
      const darkX = 3840 + pwOffsetX;
      const darkY = 15599;
      poisByPW[pwKey].push({
        type: "chest",
        chestVariant: "dark",
        nameKey: "item_chest_dark",
        name: "Dark chest",
        x: darkX,
        y: darkY,
        biome: "lavacave",
        items: chestSpells(
          ["ALL_ACID", "ALL_NUKES", "ALL_DISCS", "ALL_ROCKETS", "ALL_BLACKHOLES", "ALL_DEATHCROSSES"],
          darkX,
          darkY,
        ),
      } as any);
      const coralX = 11519 + pwOffsetX;
      const coralY = -4886;
      poisByPW[pwKey].push({
        type: "chest",
        chestVariant: "coral",
        nameKey: "item_chest_light",
        name: "Coral chest",
        x: coralX,
        y: coralY,
        biome: "song_room",
        items: chestSpells(["DIVIDE_2", "DIVIDE_3", "DIVIDE_4", "BURST_8", "BURST_X"], coralX, coralY),
      } as any);
      poisByPW[pwKey].push({
        type: "item",
        item: "musicstone",
        nameKey: "item_musicstone",
        name: "Kuulokivi",
        x: -3324 + pwOffsetX,
        y: 3328,
        biome: "mountain_tree",
      } as any);
      poisByPW[pwKey].push({
        type: "item",
        item: "karl",
        name: "Karl",
        x: 3239 + pwOffsetX,
        y: 2400,
        biome: "snowcave",
      } as any);
      // Overworld Music Machines (music boxes). Telescope only registers the
      // spawn pixel for snowchasm, so the overworld ones are never emitted —
      // add them here. No in-game name key exists for the prop, so plain labels.
      // Tweak this single offset to nudge every music machine's marker until the
      // alignment looks right (x = right, y = up is negative).
      const musicMachineLocalAlignmentFix = { x: 13, y: -5 };
      const mmx = musicMachineLocalAlignmentFix.x;
      const mmy = musicMachineLocalAlignmentFix.y;
      poisByPW[pwKey].push({
        type: "item",
        item: "music_machine",
        name: "Music Machine (Pond)",
        x: 2799 + pwOffsetX + mmx,
        y: 282 + mmy,
        biome: "lake",
      } as any);
      poisByPW[pwKey].push({
        type: "item",
        item: "music_machine",
        name: "Music Machine (Lake)",
        x: -12188 + pwOffsetX + mmx,
        y: -385 + mmy,
        biome: "lake",
      } as any);
      poisByPW[pwKey].push({
        type: "item",
        item: "music_machine",
        name: "Music Machine (Tree)",
        x: -1919 + pwOffsetX + mmx,
        y: -1366 + mmy,
        biome: "mountain_tree",
      } as any);
      poisByPW[pwKey].push({
        type: "item",
        item: "music_machine",
        name: "Music Machine (Desert)",
        x: 14678 + pwOffsetX + mmx,
        y: -35 + mmy,
        biome: "desert",
      } as any);

      // Teleport structures + destination chambers, anchored to the scanner's
      // per-seed pixel scenes. All are painted into the baked background, so
      // the POIs are click-only targets. Named so ONE search ("Buried Eye" /
      // "Meditation") surfaces the structure AND its chamber.
      const sceneMarker = (sceneName: string, item: string, name: string, wiki: string): void => {
        const sc = (pixelScenesByPW[pwKey] || []).find((s: any) => s.name === sceneName);
        if (!sc) return;
        poisByPW[pwKey].push({
          type: "item",
          item,
          name,
          wiki,
          clickOnly: true,
          x: sc.x + (sc.width || 0) / 2,
          y: sc.y + (sc.height || 0) / 2,
        } as any);
      };

      sceneMarker(
        "hourglass_chamber",
        "hourglass_chamber",
        "Hourglass Chamber",
        "https://noita.wiki.gg/wiki/The_Hourglass_Chamber",
      );
      sceneMarker("eyespot", "buried_eye", "Buried Eye", "https://noita.wiki.gg/wiki/Buried_Eye");
      sceneMarker("secret_chamber", "buried_eye_chamber", "Buried Eye Chamber", "https://noita.wiki.gg/wiki/Buried_Eye");
      sceneMarker(
        "cube_chamber",
        "meditation_chamber",
        "Meditation Chamber",
        "https://noita.wiki.gg/wiki/Meditation_Chamber",
      );

      poisByPW[pwKey].push(...templeCrystals(pixelScenesByPW[pwKey] ?? [], pw));
    }
  }
  if (ngPlus === 0 && poisByPW['0,0']) {

    // Hand Statues (Munkki spawners): snowcave init() picks 8 positions seeded by
    // the world seed within x:[-2350,2350], y:[3140,4500] and loads
    // statue_hand.png at (pos-22) (snowcave.lua:1068-1088). Reproduce the same
    // ProceduralRandomi draws so the positions match the seed exactly. These do
    // NOT spawn in parallel worlds (wiki: Munkki), so main world (pw 0) only.
    {
      const handPrng = new NollaPrng(0);
      for (let i = 1; i <= 8; i++) {
        const px = handPrng.ProceduralRandomi(seed, 109, i * 53, -2350, 2350);
        const py = handPrng.ProceduralRandomi(seed, 111, i * 2.9, 3140, 4500);
        poisByPW["0,0"]?.push({
          type: "item",
          item: "statue_hand",
          name: "Hand statue",
          wiki: "https://noita.wiki.gg/wiki/Munkki",
          x: px,
          y: py,
          biome: "snowcave",
        } as any);
      }
    }

    // Greed Curse Pedestal: the green curse crystal (greed_curse.png) on the
    // pedestal near spawn — fixed structure, main world only. The secret_greed
    // and avarice pillar gotos resolve to this POI (itemId "greed_curse").
    poisByPW["0,0"]?.push({
      type: "item",
      item: "greed_curse",
      name: "Greed Curse Pedestal",
      wiki: "https://noita.wiki.gg/wiki/Curse_of_Greed",
      x: -1376,
      y: -455,
      biome: "mountain_tree",
    } as any);

    poisByPW["0,0"]?.push(...scaleStones(pixelScenesByPW["0,0"] ?? []));

    // Iron (steel) chest holding The End Of Everything (ALL_SPELLS) in the deep
    // End of Everything room. Fixed main-world spawn the telescope scanner never
    // emits — place it statically.
    poisByPW["0,0"]?.push({
      type: "chest",
      chestVariant: "steel",
      name: "Iron chest",
      x: -5036,
      y: 15149,
      biome: "the_end",
      wiki: "https://noita.wiki.gg/wiki/The_End_of_Everything",
      items: [{ type: "item", item: "spell", spell: "ALL_SPELLS", name: "The End Of Everything" }],
    } as any);

    // Essence Eaters guarding the overworld essence altars. Absolute world
    // positions (one per parallel world already baked into the coords), so they
    // are placed once each rather than offset inside the PW loop.
    const essenceEaters: Array<[number, number]> = [
      [12569, 16],
      [23783, 16],
      [-23783, 16], // desert EEs (PW 0 / +1 / -1)
      [48925, 4], // desert EE (far east)
      [-6883, -169],
      [29469, -174],
      [-43235, -174], // snow-wasteland EEs (PW 0 / +1 / -1)
    ];
    for (const [ex, ey] of essenceEaters) {
      // Essence Eaters convert any carried essence into its corresponding
      // elemental stone (https://noita.wiki.gg/wiki/Essence_Eater). The stones
      // are NOT world spawns — they only appear if the player sacrifices an
      // essence here — so they are listed as this POI's potential drops in the
      // card, not painted as separate map markers. stoneDrops sprites resolve
      // via getSpriteKey (vuoksikivi -> item:waterstone; kiuaskivi/ukkoskivi/
      // kakkakikkare via their maps; stonestone via the default item:<id>).
      poisByPW["0,0"]?.push({
        type: "item",
        item: "essence_eater",
        nameKey: "item_essence_stone",
        name: "Essence Eater",
        x: ex,
        y: ey,
        biome: "desert",
        stoneDrops: [
          { item: "kiuaskivi", nameKey: "item_brimstone", name: "Kiuaskivi" }, // Essence of Fire
          { item: "vuoksikivi", nameKey: "item_waterstone", name: "Vuoksikivi" }, // Essence of Water
          { item: "ukkoskivi", nameKey: "item_thunderstone", name: "Ukkoskivi" }, // Essence of Air
          { item: "stonestone", nameKey: "item_stonestone", name: "Tannerkivi" }, // Essence of Earth
          { item: "kakkakikkare", nameKey: "item_kakka", name: "Kakkakikkare" }, // Essence of Spirits
        ],
      } as any);
    }

    // Emerald Tablets (orb-room lore books). The orbs themselves render on the
    // dynamic map from data/orbs.json (biomeData.orbs is empty on NG), and each
    // orbroom_NN.lua spawns book_NN at (orb - 30, orb + 40). So derive one
    // Emerald Tablet POI per dynamic-map orb directly from orbs.json. The orb's
    // icon index (orb_NN.png) maps to its volume title (booktitleNN in common.csv).
    for (const orb of orbsData as any[]) {
      if (!orb.maps || !orb.maps.includes("dynamic-main-branch")) continue;
      const idxMatch = String(orb.icon || "").match(/orb_(\d+)\.png/);
      const titleKey = idxMatch ? `booktitle${idxMatch[1]}` : undefined;
      // Per-orb spawn nudges where the generic (orb-30, +40) offset lands wrong.
      const isSeaOfLava = String(orb.name || "").includes("Sea of Lava");
      poisByPW["0,0"]?.push({
        type: "item",
        item: "emerald_tablet",
        name: orb.name ? `Emerald Tablet (${String(orb.name).replace(/^Orb:\s*/, "")})` : "Emerald Tablet",
        titleKey,
        wiki: "https://noita.wiki.gg/wiki/Emerald_Tablet",
        x: orb.x - 30 + (isSeaOfLava ? 10 : 0),
        y: orb.y + 40 + (isSeaOfLava ? -10 : 0),
        biome: "orb_room",
      } as any);
    }

    // Lava-lake Emerald Tablet ("Tabula Smaragdina", book_corpse). Spawned by the
    // lavalake static scene, not orbs.json — placed explicitly at the world coord.
    poisByPW["0,0"]?.push({
      type: "item",
      item: "emerald_tablet",
      name: "Emerald Tablet (Lava lake)",
      titleKey: "booktitle_corpse",
      wiki: "https://noita.wiki.gg/wiki/Emerald_Tablet",
      x: 2337,
      y: 843,
      biome: "lavalake",
    } as any);

    // Tree Emerald Tablet ("Secretorum Hermetis", book_tree). Spawned by the
    // mountain_tree static scene (mountain_tree.lua spawn_book), not orbs.json.
    poisByPW["0,0"]?.push({
      type: "item",
      item: "emerald_tablet",
      name: "Emerald Tablet (Tree)",
      titleKey: "booktitle_tree",
      wiki: "https://noita.wiki.gg/wiki/Emerald_Tablet",
      x: -1328,
      y: -156,
      biome: "mountain_tree",
    } as any);

    // Achievement Pillars (mountain_tree.lua spawn_pillars): 6 pillars built
    // from per-achievement segments. Daily / no-mod -> everything unlocked
    // (full colour). Mod with the dedicated pillar channel (opts.pillarFlags,
    // `&p=`) -> exact per-achievement state. Older mod / `&u=`-only -> coarse
    // spell-key inference (FLAG_TO_UNLOCK_KEY). Anchored at items.json "Pillars".
    {
      const isUnlocked = dailySeed
        ? () => true
        : opts.pillarFlags != null
          ? makePillarUnlockPredicateFromFlags(opts.pillarFlags)
          : makePillarUnlockPredicate(opts.unlocks ?? null);
      for (const seg of buildPillarSegments(PILLAR_BASE.x, PILLAR_BASE.y, isUnlocked)) {
        poisByPW["0,0"]?.push(seg as any);
      }
    }
  }

  // Approximate-renderer fallback for heaven/hell temples in all parallel worlds.
  // Native terrain uses the Wang layers and omits these coarse overlays.
  // addStaticPixelScenes skips chunk-based scenes when pwIndexVertical !== 0,
  // so Spirited (potion_mimics) and Ominous (darkness) temple foregrounds
  // never get generated. We scan biomeData.pixels directly and create pixel
  // scene entries whose keys match the _fg.png index in data.zip.
  // Scale wang pixel dimensions (TILE_SIZE=10) to match main-world wang renderer output.
  const TEMPLE_BIOME_COLORS: Record<number, { key: string; name: string; w: number; h: number }> = {
    0xffff00fe: { key: "static_tile/temples-assets/potion_mimics", name: "potion_mimics", w: 1530, h: 1540 },
    0xffff00fd: { key: "static_tile/temples-assets/darkness", name: "darkness", w: 1530, h: 940 },
  };
  const templeMw = worldSize;
  for (const pw of parallelWorlds) {
    const pwKey = `${pw},0`;
    if (!pixelScenesByPW[pwKey]) pixelScenesByPW[pwKey] = [];
    for (const pvt of [-1, 1]) {
      // Only place one image per temple type (they span multiple biome chunks)
      const placed = new Set<number>();
      for (let by = 0; by < 48; by++) {
        for (let bx = 0; bx < templeMw; bx++) {
          const biomeColor = biomeData.pixels[by * templeMw + bx];
          const templeInfo = TEMPLE_BIOME_COLORS[biomeColor];
          if (!templeInfo || placed.has(biomeColor)) continue;
          placed.add(biomeColor);
          const chunkX = bx * 512 - templeMw * 256 + pw * templeMw * 512;
          const chunkY = by * 512 - 14 * 512 + pvt * 48 * 512;
          pixelScenesByPW[pwKey].push({
            imgElement: null as any,
            x: chunkX,
            y: chunkY,
            width: templeInfo.w,
            height: templeInfo.h,
            name: templeInfo.name,
            key: templeInfo.key,
          });
        }
      }
    }
  }

  // Essence rooms (Essence of Earth/Air/Water/Spirits). These are fixed
  // biome-map rooms (hasStuff:false) so telescope never emits a POI for them.
  // Scan biomeData.pixels for the four essence biome colors and place one POI
  // at the chunk center of each. (Fire essence only exists at NG+ essence
  // altars, not as a biome room, so it is not emitted here.) Main world only.
  {
    const essMw = worldSize;
    const ESSENCE_COLORS: Record<number, { material: string; name: string; wiki: string }> = {
      0xff157cb0: {
        material: "laser",
        name: "Essence of Earth",
        wiki: "https://noita.wiki.gg/wiki/Essences#Essence_of_Earth",
      },
      0xff157cb8: {
        material: "air",
        name: "Essence of Air",
        wiki: "https://noita.wiki.gg/wiki/Essences#Essence_of_Air",
      },
      0xff157cb5: {
        material: "water",
        name: "Essence of Water",
        wiki: "https://noita.wiki.gg/wiki/Essences#Essence_of_Water",
      },
      0xff157cb6: {
        material: "alcohol",
        name: "Essence of Spirits",
        wiki: "https://noita.wiki.gg/wiki/Essences#Essence_of_Spirits",
      },
    };
    const mainKey = "0,0";
    if (poisByPW[mainKey]) {
      const seen = new Set<number>();
      for (let by = 0; by < 48; by++) {
        for (let bx = 0; bx < essMw; bx++) {
          const color = biomeData.pixels[by * essMw + bx] >>> 0;
          const info = ESSENCE_COLORS[color];
          if (!info || seen.has(color)) continue;
          seen.add(color);
          poisByPW[mainKey].push({
            type: "item",
            item: "essence",
            material: info.material,
            name: info.name,
            wiki: info.wiki,
            x: bx * 512 + 256 - essMw * 256,
            y: by * 512 + 256 - 14 * 512,
          } as any);
        }
      }
      // Essence of Fire is not a biome room (so the scan above misses it); it
      // sits at a fixed overworld essence-altar spot. Add it explicitly.
      poisByPW[mainKey].push({
        type: "item",
        item: "essence",
        material: "fire",
        name: "Essence of Fire",
        wiki: "https://noita.wiki.gg/wiki/Essences#Essence_of_Fire",
        x: -14062,
        y: 370,
      } as any);
    }
  }

  for (const pw of parallelWorlds) {
    if (Math.abs(pw) > 1) continue;
    const key = `${pw},0`, pois = poisByPW[key];
    if (!pois) continue;
    if (pw === 0 && !isNGP && gameMode === "nightmare")
      pois.push(...nightmareStartPerks(seed, pixelScenesByPW[key] ?? [], rules.getPerkDeck));
    pois.push(...templePerks(pois, seed, ngPlus, pw, gameMode, rules));
    // Append after existing placements to preserve their shared-link indices.
    if (pw === 0 && ngPlus === 0 && !isNGP && gameMode === "normal")
      addHourglassCavern(pois, pixelScenesByPW[key]);
  }
}

// Static scenes bypass the Wang callback scan. Noita loads one mirrored
// template in the main world and invokes its callbacks at scene-local pixels.
function addHourglassCavern(pois: POI[], scenes: PixelScene[] | undefined) {
  const room = scenes?.find(s => s.name === "side_cavern_left" || s.name === "side_cavern_right" ||
    s.name === "snowcastle_cavern" || (s.name === "cavern" && s.key?.includes("snowcastle")));
  if (!room) return;
  const right = room.x > 0;
  // Match spawn_hourglass_master so the specific click target replaces the
  // generic portal target without changing its on-map animation.
  pois.push({
    type: "item", item: "hourglass", name: "Hourglass", clickOnly: true,
    wiki: "https://noita.wiki.gg/wiki/The_Hourglass_Chamber",
    x: room.x + (right ? 222 : 289), y: room.y + 68, biome: "snowcastle",
  });
  // spawn(g_fish, x, y, 0, 0) adds (5, 5) without jitter. Use one creature
  // marker at the shared spawn and leave the solid callback cell intact.
  const x = room.x + (right ? 458 : 53) + 5, y = room.y + 398 + 5;
  pois.push({
    type: "enemies",
    items: [{ type: "entity", entity: "fish", x, y }],
    x, y, biome: "snowcastle_cavern",
  });
}
