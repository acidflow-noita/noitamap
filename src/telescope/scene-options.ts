/** Runtime pixel scene toggle config. Categories can be turned on/off. */
export const pixelSceneConfig = {
  /** Master toggle — disables all pixel scenes when false */
  enabled: true,
  /** Skip lists by scene name */
  skipNames: new Set([
    // Player rooms — not relevant for map
    'essence_altar',
    'essence_altar_desert',
    'fishing_hut',
    'scale',
    'meatroom',
    'roboroom',
    'gourd_room',
    'ocarina',
    'funroom',
    'lavalake_racing',
    'secret_lab',
    'altar_top',
    'altar_top_ending',
    'hourglass_chamber',
    'watercave',
    'altar_top_water',
    'altar_top_lava',
    'altar_top_blood',
    'altar_top_oil',
    'altar_top_radioactive',
    // Holy-mountain altars are fully rendered into the prebaked background map;
    // the pixel scene would repaint slab + art on top. Same names cover both the
    // spawn-function ("temple/altar*") and biome-color ("temple_altar*/altar*")
    // sources. No collision: coalmine/snowcave altars use distinct *_capsule names.
    'altar',
    'altar_left',
    'altar_right',
    'altar_right_snowcastle',
    'teleportroom',
    'mystery_teleport',
    'robot_egg',
    'secret_chamber',
    'cube_chamber',
    'alchemist_secret',
    'alchemist_secret_music',
    'null_room',
    'eyespot',
    'yourroom',
    'yourroom_entrance',
    'yourroom_npc',
    'yourroom_coffin',
    'yourroom_coffin_entrance',
    'yourroom_coffin_npc',
    // Boss/special scenes — misplaced if duplicated from scanner
    'boss_arena',
    'boss_arena_top',
    'boss_victoryroom',
    // Spliced scenes prebaked in map capture
    'tree',
    'mountain_lake',
    'lavalake2',
    'lavalake_pit_bottom',
    'skull',
    'skull_in_desert',
    'lake_statue',
    // Static scenes prebaked in map capture
    'lavalake_pit',
    'lavalake_pit_cracked',
    'cauldron',
    'cliff',
    'rainbow_cloud',
    'huussi',
    'snowy_ruins_eye_pillar',
    'desert_ruins_base_01',
    'music_machine_stand',
    'bunker',
    'bunker2',
    'greed_treasure',
    // Biome color scenes prebaked in map capture
    'dragoncave',
    'roadblock',
    'wizardcave_entrance',
    // Pyramid scenes - prebaked in map art
    'left',
    'right',
  ]),
  /** Skip lists by biome prefix in scene key */
  skipBiomes: new Set([
    'dragoncave', // prebaked in static map art
    'mountain', // mountain scenes are prebaked in map capture
    'pyramid', // pyramid scenes are prebaked in map capture
  ]),
  /** Category toggles */
  categories: {
    static: true, // hardcoded-position scenes (pyramid boss, fishing hut, etc.)
    biomeChunk: true, // biome-color-driven chunk scenes (orbrooms, essencerooms, etc.)
    spawned: true, // scenes placed by spawn functions (shops, oiltanks, etc.)
    spliced: true, // spliced scenes (watercave edges, mountain_lake, etc.)
    temple: true, // holy mountain altar scenes
    friendRoom: true, // friend caves
    watercave: true, // watercave layouts
    snowcastle: true, // snowcastle_cavern (hiisi hourglass shop)
  } as Record<string, boolean>,
  /** Custom skip function — return true to skip a scene. */
  skipFn: ((s: { name: string; key: string; x: number; y: number }) => {
    // Skip lake essenceroom (prebaked at ~-14000,13570) but keep tower one (~10000,4350)
    if (s.name === 'essenceroom' && s.x < 0) return true;
    return false;
  }) as ((scene: { name: string; key: string; x: number; y: number }) => boolean) | null,
  /** Global per-layer toggles for compositing */
  layers: {
    background: true, // _background.png (bottom layer)
    mid: true, // imgElement/recolored (middle layer from telescope)
    visual: true, // _visual.png (top layer)
  },
  /**
   * Per-scene layer overrides. Keyed by scene name (e.g. "friendroom", "altar_top").
   * Each value: { background?: boolean, mid?: boolean, visual?: boolean }
   * Unset properties fall back to global `layers` defaults.
   * Example: layerOverrides["friendroom"] = { background: false, mid: true, visual: true }
   */
  layerOverrides: {} as Record<string, { background?: boolean; mid?: boolean; visual?: boolean }>,
};
