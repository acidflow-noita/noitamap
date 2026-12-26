/*! Derived from Lymm37/noita-telescope, copyright (c) 2026 Lymm, MIT. See wands/LICENSE.txt.
 * Full-pixel source revision 229a7ebc0ad8a1116508ed482d5f879e178e9760.
 * Uses pixel_scene_backgrounds.js, pixel_scene_visuals.js and pixel_scene_edge_flags.js.
 */

// Preserve insertion order within each folder. The decal-only worker can
// import the seam keys without constructing the scene or overlay tables.
export const SKIP_SEAM_EDGE_BIOMES = /* @__PURE__ */ new Set([
  0x008080, 0x018080, 0x028080, 0x085b77, 0x204060, 0x208080, 0x214060, 0x224060, 0x234060, 0x364d24,
  0x39401a, 0x39401b, 0x39401c, 0x39401d, 0x3d5a3d, 0x3d5a4f, 0x408080, 0x4118d6, 0x418080, 0x428080,
  0x438080, 0x50eed7, 0x608080, 0x7be311, 0x9e4302, 0xc08080, 0xc08082, 0xff6a02, 0xff8080, 0xffa717,
]);
export const SKIP_EDGE_TEXTURE_SCENES = /* @__PURE__ */ new Set([
  'general/bunker', 'general/bunker2', 'general/clean_entrance', 'general/fishing_hut', 'general/huussi',
  'overworld/essence_altar', 'overworld/essence_altar_desert', 'overworld/snowy_ruins_eye_pillar',
]);

const root = 'data/backgrounds/biome_impl/';
const diamond = root + 'essenceroom_background_diamond.png';
export const SCENE_BACKGROUNDS_BY_BIOME: Record<string, Record<string, string>> = {
  essenceroom_air: { essenceroom: diamond },
  moon_room: { essenceroom: diamond },
  rock_room: { essenceroom: diamond },
};

// Resolve folder aliases and alternate art in the index itself. A single
// parse keeps the 102 ordered paths off the worker's JavaScript parser.
export const SCENE_BACKGROUNDS: Record<string, string> = /* @__PURE__ */ JSON.parse(
  '{' +
  '"coalmine/oiltank_puzzle":"data/backgrounds/biome_impl/coalmine/oiltank_puzzle_background.png",' +
  '"coalmine/receptacle_oil":"data/backgrounds/biome_impl/coalmine/receptacle_oil_background.png",' +
  '"excavationsite/cube_chamber":"data/backgrounds/biome_impl/excavationsite/cube_chamber_background.png",' +
  '"excavationsite/machine_1":"data/backgrounds/biome_impl/excavationsite/machine_1_background.png",' +
  '"excavationsite/machine_1_alt":"data/backgrounds/biome_impl/excavationsite/machine_1_background.png",' +
  '"excavationsite/machine_2":"data/backgrounds/biome_impl/excavationsite/machine_2_background.png",' +
  '"excavationsite/machine_2_alt":"data/backgrounds/biome_impl/excavationsite/machine_2_background.png",' +
  '"excavationsite/machine_3b":"data/backgrounds/biome_impl/excavationsite/machine_3b_background.png",' +
  '"excavationsite/machine_3b_alt":"data/backgrounds/biome_impl/excavationsite/machine_3b_background.png",' +
  '"excavationsite/machine_4":"data/backgrounds/biome_impl/excavationsite/machine_4_background.png",' +
  '"excavationsite/machine_4_alt":"data/backgrounds/biome_impl/excavationsite/machine_4_background.png",' +
  '"excavationsite/machine_5":"data/backgrounds/biome_impl/excavationsite/machine_5_background.png",' +
  '"excavationsite/machine_5_alt":"data/backgrounds/biome_impl/excavationsite/machine_5_background.png",' +
  '"excavationsite/machine_7":"data/backgrounds/biome_impl/excavationsite/machine_5_background.png",' +
  '"excavationsite/machine_7_alt":"data/backgrounds/biome_impl/excavationsite/machine_5_background.png",' +
  '"excavationsite/receptacle_steam":"data/backgrounds/biome_impl/excavationsite/receptacle_steam_background.png",' +
  '"general/acidtank":"data/backgrounds/biome_impl/acidtank_background.png",' +
  '"general/acidtank_2":"data/backgrounds/biome_impl/acidtank_2_background.png",' +
  '"general/boss_victoryroom":"data/backgrounds/biome_impl/boss_victoryroom_background.png",' +
  '"general/bunker":"data/backgrounds/biome_impl/bunker_background.png",' +
  '"general/bunker2":"data/backgrounds/biome_impl/bunker_background.png",' +
  '"general/cavern":"data/backgrounds/biome_impl/cavern_background.png",' +
  '"general/dragoncave":"data/backgrounds/biome_impl/dragoncave_background.png",' +
  '"general/essenceroom":"data/backgrounds/biome_impl/essenceroom_background_with_diamond.png",' +
  '"general/essenceroom_submerged":"data/backgrounds/biome_impl/essenceroom_background_with_diamond.png",' +
  '"general/fishing_hut":"data/backgrounds/biome_impl/fishing_hut_background.png",' +
  '"general/greed_treasure":"data/backgrounds/biome_impl/greed_treasure_background.png",' +
  '"general/lavalake_racing":"data/backgrounds/biome_impl/lavalake_racing_background.png",' +
  '"general/mystery_teleport":"data/backgrounds/biome_impl/essenceroom_background.png",' +
  '"general/orbroom":"data/backgrounds/biome_impl/orbroom_background.png",' +
  '"general/robot_egg":"data/backgrounds/biome_impl/robot_egg_background.png",' +
  '"general/secret_lab":"data/backgrounds/biome_impl/secret_lab_background.png",' +
  '"general/wizardcave_entrance":"data/backgrounds/biome_impl/wizardcave_entrance_background.png",' +
  '"mountain/hall":"data/backgrounds/biome_impl/mountain/hall_background.png",' +
  '"mountain/left":"data/backgrounds/biome_impl/mountain/left_background.png",' +
  '"mountain/left_entrance":"data/backgrounds/biome_impl/mountain/left_entrance_background.png",' +
  '"mountain/left_entrance_below":"data/backgrounds/biome_impl/mountain/left_entrance_below_background.png",' +
  '"mountain/left_stub":"data/backgrounds/biome_impl/mountain/left_stub_background.png",' +
  '"mountain/right":"data/backgrounds/biome_impl/mountain/right_background.png",' +
  '"mountain/right_2":"data/backgrounds/biome_impl/mountain/right_background.png",' +
  '"mountain/right_entrance":"data/backgrounds/biome_impl/mountain/right_entrance_background.png",' +
  '"mountain/right_stub":"data/backgrounds/biome_impl/mountain/right_stub_background.png",' +
  '"pyramid/entrance":"data/backgrounds/biome_impl/pyramid/entrance_background.png",' +
  '"pyramid/top":"data/backgrounds/biome_impl/pyramid/top_background.png",' +
  '"rainforest/hut01":"data/backgrounds/biome_impl/rainforest/hut01_background.png",' +
  '"rainforest/plantlife":"data/backgrounds/biome_impl/rainforest/plantlife_background.png",' +
  '"rainforest_dark/hut01":"data/backgrounds/biome_impl/rainforest/hut01_background.png",' +
  '"rainforest_dark/plantlife":"data/backgrounds/biome_impl/rainforest/plantlife_background.png",' +
  '"rainforest_open/hut01":"data/backgrounds/biome_impl/rainforest/hut01_background.png",' +
  '"rainforest_open/plantlife":"data/backgrounds/biome_impl/rainforest/plantlife_background.png",' +
  '"snowcastle/bar":"data/backgrounds/biome_impl/snowcastle/bar_background.png",' +
  '"snowcastle/bedroom":"data/backgrounds/biome_impl/snowcastle/bedroom_background.png",' +
  '"snowcastle/drill":"data/backgrounds/biome_impl/snowcastle/drill_background.png",' +
  '"snowcastle/forge":"data/backgrounds/biome_impl/snowcastle/forge_background.png",' +
  '"snowcastle/greenhouse":"data/backgrounds/biome_impl/snowcastle/greenhouse_background.png",' +
  '"snowcastle/hourglass_chamber":"data/backgrounds/biome_impl/snowcastle/hourglass_chamber_background.png",' +
  '"snowcastle/pod_large_01":"data/backgrounds/biome_impl/snowcastle/pod_large_01_background.png",' +
  '"snowcastle/pod_small_l_01":"data/backgrounds/biome_impl/snowcastle/pod_small_l_01_background.png",' +
  '"snowcastle/pod_small_r_01":"data/backgrounds/biome_impl/snowcastle/pod_small_r_01_background.png",' +
  '"snowcastle/sauna":"data/backgrounds/biome_impl/snowcastle/sauna_background.png",' +
  '"snowcastle/side_cavern_left":"data/backgrounds/biome_impl/snowcastle/side_cavern_left_background.png",' +
  '"snowcastle/side_cavern_right":"data/backgrounds/biome_impl/snowcastle/side_cavern_right_background.png",' +
  '"snowcave/acidtank":"data/backgrounds/biome_impl/acidtank_background.png",' +
  '"snowcave/acidtank_2":"data/backgrounds/biome_impl/acidtank_2_background.png",' +
  '"snowcave/horizontalobservatory":"data/backgrounds/biome_impl/snowcave/horizontalobservatory_background.png",' +
  '"snowcave/horizontalobservatory2":"data/backgrounds/biome_impl/snowcave/horizontalobservatory2_background.png",' +
  '"snowcave/horizontalobservatory3":"data/backgrounds/biome_impl/snowcave/horizontalobservatory3_background.png",' +
  '"snowcave/puzzle_capsule":"data/backgrounds/biome_impl/snowcave/puzzle_capsule_background.png",' +
  '"snowcave/puzzle_capsule_b":"data/backgrounds/biome_impl/snowcave/puzzle_capsule_b_background.png",' +
  '"snowcave/receptacle_water":"data/backgrounds/biome_impl/snowcave/receptacle_water_background.png",' +
  '"snowcave/snowcastle":"data/backgrounds/biome_impl/snowcave/snowcastle_background.png",' +
  '"snowcave/tinyobservatory":"data/backgrounds/biome_impl/snowcave/tinyobservatory_background.png",' +
  '"snowcave/tinyobservatory2":"data/backgrounds/biome_impl/snowcave/tinyobservatory2_background.png",' +
  '"snowcave/verticalobservatory":"data/backgrounds/biome_impl/snowcave/verticalobservatory_background.png",' +
  '"snowcave/verticalobservatory2":"data/backgrounds/biome_impl/snowcave/verticalobservatory2_background.png",' +
  '"snowcave/verticalobservatory2_alt":"data/backgrounds/biome_impl/snowcave/verticalobservatory2_background.png",' +
  '"snowcave/verticalobservatory_alt":"data/backgrounds/biome_impl/snowcave/verticalobservatory_background.png",' +
  '"spliced/boss_arena":"data/pixel_scenes/spliced/boss_arena_background.png",' +
  '"spliced/gourd_room":"data/pixel_scenes/spliced/gourd_room_background.png",' +
  '"spliced/lake_statue":"data/pixel_scenes/spliced/lake_statue_background.png",' +
  '"spliced/lavalake_pit_bottom":"data/pixel_scenes/spliced/lavalake_pit_bottom_background.png",' +
  '"spliced/moon":"data/pixel_scenes/spliced/moon_background.png",' +
  '"spliced/moon_dark":"data/pixel_scenes/spliced/moon_dark_background.png",' +
  '"spliced/tree":"data/pixel_scenes/spliced/tree_background.png",' +
  '"spliced/watercave":"data/pixel_scenes/spliced/watercave_background.png",' +
  '"temple/altar":"data/backgrounds/biome_impl/temple/altar_background.png",' +
  '"temple/altar_empty":"data/backgrounds/biome_impl/temple/altar_background.png",' +
  '"temple/altar_left":"data/backgrounds/biome_impl/temple/altar_left_background.png",' +
  '"temple/altar_right":"data/backgrounds/biome_impl/temple/altar_right_background.png",' +
  '"temple/altar_right_snowcastle":"data/backgrounds/biome_impl/temple/altar_right_background.png",' +
  '"vault/acidtank":"data/backgrounds/biome_impl/vault/acidtank_background.png",' +
  '"vault/brain_room":"data/backgrounds/biome_impl/vault/brain_room_background.png",' +
  '"vault/catwalk_01":"data/backgrounds/biome_impl/vault/catwalk_01_background.png",' +
  '"vault/catwalk_02":"data/backgrounds/biome_impl/vault/catwalk_02_background.png",' +
  '"vault/catwalk_02b":"data/backgrounds/biome_impl/vault/catwalk_02b_background.png",' +
  '"vault/catwalk_03":"data/backgrounds/biome_impl/vault/catwalk_03_background.png",' +
  '"vault/catwalk_04":"data/backgrounds/biome_impl/vault/catwalk_04_background.png",' +
  '"vault/electric_tunnel_room":"data/backgrounds/biome_impl/vault/electric_tunnel_room_background.png",' +
  '"vault/lab":"data/backgrounds/biome_impl/vault/lab_background.png",' +
  '"vault/lab2":"data/backgrounds/biome_impl/vault/lab2_background.png",' +
  '"vault/lab3":"data/backgrounds/biome_impl/vault/lab3_background.png",' +
  '"vault/lab_puzzle":"data/backgrounds/biome_impl/vault/lab_puzzle_background.png"' +
  '}',
);

// Scene keys contain no spaces. The order matches the source overlay list.
const visualKeys = (
  'coalmine/altar coalmine/carthill coalmine/coalpit01 coalmine/coalpit02 coalmine/coalpit03 ' +
  'coalmine/coalpit04 coalmine/coalpit05 coalmine/laboratory coalmine/oiltank_1 coalmine/oiltank_2 ' +
  'coalmine/oiltank_3 coalmine/oiltank_4 coalmine/oiltank_alt coalmine/oiltank_puzzle ' +
  'coalmine/physics_01 coalmine/physics_02 coalmine/physics_swing_puzzle coalmine/receptacle_oil ' +
  'coalmine/shop coalmine/shrine01 coalmine/shrine02 coalmine/slimepit coalmine/swarm ' +
  'coalmine/wandtrap_h_01 coalmine/wandtrap_h_02 coalmine/wandtrap_h_03 coalmine/wandtrap_h_04 ' +
  'coalmine/wandtrap_h_05 coalmine/wandtrap_h_06 ' +
  'crypt/beam_01 crypt/beam_02 crypt/beam_03 crypt/beam_04 crypt/beam_05 crypt/beam_06 ' +
  'crypt/beam_07 crypt/beam_08 crypt/cavein_01 crypt/cavein_03 crypt/cavein_04 crypt/lavaroom ' +
  'crypt/pit crypt/room_gate_drop crypt/room_liquid_funnel crypt/shop crypt/water_lava ' +
  'excavationsite/cube_chamber excavationsite/gunpowderpool_01 excavationsite/gunpowderpool_02 ' +
  'excavationsite/gunpowderpool_03 excavationsite/gunpowderpool_04 excavationsite/machine_1 ' +
  'excavationsite/machine_2 excavationsite/machine_3 excavationsite/machine_3b ' +
  'excavationsite/machine_4 excavationsite/machine_5 excavationsite/machine_6 ' +
  'excavationsite/meditation_cube excavationsite/oiltank_1 excavationsite/puzzleroom_02 ' +
  'excavationsite/puzzleroom_03 excavationsite/shop ' +
  'general/acidtank general/acidtank_2 general/alchemist_secret general/alchemist_secret_music ' +
  'general/altar general/boss_victoryroom general/bunker general/dragoncave general/essenceroom ' +
  'general/eyespot general/fishing_hut general/huussi general/null_room general/orbroom ' +
  'general/physics_tank general/potion_altar general/potion_altar_vault general/robot_egg ' +
  'general/secret_lab general/tank_liquid_3 general/tank_liquid_4 general/wand_altar ' +
  'general/wand_altar_vault general/wizardcave_entrance ' +
  'liquidcave/container_01 ' +
  'mountain/floating_island mountain/hall mountain/hall_b mountain/hall_br mountain/hall_r ' +
  'mountain/left mountain/left_2 mountain/left_3 mountain/left_entrance mountain/right ' +
  'mountain/right_entrance mountain/right_entrance_2 ' +
  'overworld/cliff overworld/desert_ruins_base_01 overworld/desert_ruins_base_02 ' +
  'overworld/desert_ruins_base_03 overworld/desert_ruins_block_01 overworld/desert_ruins_block_02 ' +
  'overworld/desert_ruins_block_03 overworld/desert_ruins_block_04 overworld/desert_ruins_block_05 ' +
  'overworld/desert_ruins_block_06 overworld/desert_ruins_block_07 overworld/desert_ruins_block_08 ' +
  'overworld/essence_altar overworld/essence_altar_desert overworld/music_machine_stand ' +
  'overworld/snowy_rock_01 overworld/snowy_rock_02 overworld/snowy_rock_03 overworld/snowy_rock_04 ' +
  'overworld/snowy_rock_05 overworld/snowy_ruins_base_01 overworld/snowy_ruins_base_02 ' +
  'overworld/snowy_ruins_base_03 overworld/snowy_ruins_eye_pillar overworld/snowy_ruins_pillar_01 ' +
  'overworld/snowy_ruins_pillar_02 overworld/snowy_ruins_pillar_03 overworld/snowy_ruins_pillar_04 ' +
  'overworld/snowy_ruins_pillar_05 ' +
  'pyramid/entrance pyramid/hallway pyramid/reward pyramid/top ' +
  'rainforest/oiltank_01 rainforest/rainforest_statue_01 rainforest/rainforest_statue_02 ' +
  'rainforest_dark/oiltank_01 rainforest_dark/rainforest_statue_01 ' +
  'rainforest_dark/rainforest_statue_02 ' +
  'rainforest_open/oiltank_01 rainforest_open/rainforest_statue_01 ' +
  'rainforest_open/rainforest_statue_02 ' +
  'snowcastle/bar snowcastle/drill snowcastle/forge snowcastle/greenhouse snowcastle/sauna ' +
  'snowcastle/shaft snowcastle/side_cavern_left snowcastle/side_cavern_right ' +
  'snowcave/acidtank snowcave/acidtank_2 snowcave/buried_eye snowcave/crater ' +
  'snowcave/horizontalobservatory snowcave/horizontalobservatory2 snowcave/horizontalobservatory3 ' +
  'snowcave/pipe snowcave/puzzle_capsule snowcave/puzzle_capsule_b snowcave/secret_chamber ' +
  'snowcave/shop snowcave/snowcastle snowcave/tinyobservatory snowcave/tinyobservatory2 ' +
  'snowcave/verticalobservatory snowcave/verticalobservatory2 ' +
  'spliced/boss_arena spliced/moon spliced/moon_dark spliced/skull spliced/skull_in_desert ' +
  'spliced/tree ' +
  'temple/altar temple/altar_empty temple/altar_left temple/altar_right temple/altar_top ' +
  'vault/acidtank vault/brain_room vault/entrance vault/lab vault/lab2 vault/lab3 vault/lab_puzzle ' +
  'vault/pipe_big_hor_1 vault/pipe_big_hor_2 vault/pipe_big_turn_left vault/pipe_big_turn_right ' +
  'vault/pipe_big_ver_1 vault/pipe_big_ver_2 vault/pipe_cross vault/pipe_hor_1 vault/pipe_hor_2 ' +
  'vault/pipe_hor_3 vault/pipe_turn_left vault/pipe_turn_right vault/pipe_ver_1 vault/pipe_ver_2 ' +
  'vault/pipe_ver_3 vault/pipe_ver_4 vault/shop'
);
export const VISUAL_OVERLAY_SCENES = /* @__PURE__ */ new Set(/* @__PURE__ */ visualKeys.split(' '));
