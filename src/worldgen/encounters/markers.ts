/*! Adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm, MIT. See ../wands/LICENSE.txt. */
type Spawn = { color: number; funcName: string; isPixelScene?: boolean; active?: boolean };
const marker = (color: number, funcName: string) => ({ color, funcName });
const active = (color: number, funcName: string) => ({ color, funcName, active: true });
const scene = (color: number, funcName: string) => ({ color, funcName, isPixelScene: true, active: true });

// Arrays are per biome. Entries from default and reused groups are shared
// objects, with biome-specific callbacks last so they take precedence.
export function createMarkers() {
  const BLOCK_DEFAULT_SPAWNS = [
    'wandcave', 'sandcave', 'winter_caves', 'clouds', 'the_sky', 'the_end', 'temple_altar', 'secret_lab',
  ];
  const CLOUDS_SPAWNS: Spawn[] = [];
  const COALMINE_ALT_SPAWNS: Spawn[] = [
    active(0x0000ff, 'spawn_nest'), active(0xb40000, 'spawn_fungi'), marker(0x969678, 'load_structures'),
    marker(0x967878, 'load_large_structures'), marker(0x80ff5a, 'spawn_vines'),
    active(0x33934c, 'spawn_shopitem'),
  ];
  const COALMINE_SPAWNS: Spawn[] = [
    active(0x0000ff, 'spawn_nest'), active(0xb40000, 'spawn_fungi'), marker(0x969678, 'load_structures'),
    marker(0x967878, 'load_large_structures'), marker(0x967896, 'load_i_structures'),
    marker(0x80ff5a, 'spawn_vines'), scene(0xc35700, 'load_oiltank'), scene(0x55af4b, 'load_altar'),
    marker(0x23b9c3, 'spawn_altar_torch'), marker(0x55af8c, 'spawn_skulls'), active(0x55ff8c, 'spawn_chest'),
    scene(0x4e175e, 'load_oiltank_alt'), active(0x33934c, 'spawn_shopitem'),
    active(0x50fafa, 'spawn_trapwand'), active(0xf12ab5, 'spawn_bbqbox'),
    marker(0x005cfd, 'spawn_swing_puzzle_box'), active(0x00b5fc, 'spawn_swing_puzzle_target'),
    active(0x93ca00, 'spawn_oiltank_puzzle'), active(0xb97300, 'spawn_receptacle_oil'),
  ];
  const CRYPT_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), marker(0x808000, 'spawn_statues'), scene(0x00ac33, 'load_pixel_scene3'),
    scene(0x00ac64, 'load_pixel_scene4'), scene(0x97ab00, 'load_pixel_scene5'),
    scene(0xc9d959, 'load_pixel_scene5b'), marker(0xc8c800, 'spawn_lamp2'),
    active(0x400080, 'spawn_large_enemies'), active(0xc8001a, 'spawn_ghost_crystal'),
    marker(0x82ff5a, 'spawn_crawlers'), marker(0x647d7d, 'spawn_pressureplates'),
    marker(0x649b7d, 'spawn_doors'), active(0xa07864, 'spawn_scavengers'),
    active(0xffcd2a, 'spawn_scorpions'), marker(0x2d1e5a, 'spawn_bones'), scene(0x782060, 'load_beam'),
    marker(0x783060, 'load_background_scene'), marker(0x378ec4, 'load_small_background_scene'),
    scene(0x786460, 'load_cavein'), marker(0x80ff5a, 'spawn_vines'), marker(0x535988, 'spawn_statue_back'),
    active(0x33934c, 'spawn_shopitem'),
  ];
  const DEFAULT_SPAWNS: Spawn[] = [
    active(0xff0000, 'spawn_small_enemies'), active(0x800000, 'spawn_big_enemies'),
    scene(0x00ff00, 'spawn_items'), active(0xc88d1a, 'spawn_props'), active(0xc88000, 'spawn_props2'),
    active(0xc80040, 'spawn_props3'), active(0xffff00, 'spawn_lamp'), scene(0xff0aff, 'load_pixel_scene'),
    scene(0xff0080, 'load_pixel_scene2'), active(0xff8000, 'spawn_unique_enemy'),
    active(0xc84040, 'spawn_unique_enemy2'), active(0x804040, 'spawn_unique_enemy3'),
    active(0x96c850, 'spawn_ghostlamp'), active(0x60a064, 'spawn_candles'),
    scene(0x50a000, 'spawn_potion_altar'), active(0xbca0f0, 'spawn_potions'),
    active(0x00ff5a, 'spawn_apparition'), active(0x78ffff, 'spawn_heart'), active(0x50a0f0, 'spawn_wands'),
    active(0xbf26a6, 'spawn_portal'), active(0x04a977, 'spawn_end_portal'), active(0xffd171, 'spawn_orb'),
    active(0xffd181, 'spawn_perk'), active(0xffff81, 'spawn_all_perks'), active(0xc7eb28, 'spawn_wand_trap'),
    active(0xe8ff80, 'spawn_wand_trap_ignite'), active(0x2768de, 'spawn_wand_trap_electricity_source'),
    active(0x2768df, 'spawn_wand_trap_electricity'), active(0x6b4f9b, 'spawn_moon'),
    active(0xd7b3e8, 'spawn_collapse'),
  ];
  const EXCAVATIONSITE_CUBE_CHAMBER_SPAWNS: Spawn[] = [
    marker(0x55af8c, 'spawn_skulls'), marker(0xffeedd, 'init'), marker(0x366178, 'spawn_teleporter'),
  ];
  const EXCAVATIONSITE_SPAWNS: Spawn[] = [
    active(0x0000ff, 'spawn_nest'), marker(0xff50ff, 'spawn_hanger'), scene(0x00ac64, 'load_pixel_scene4'),
    scene(0x00ac6e, 'load_pixel_scene4_alt'), marker(0x0050ff, 'spawn_wheel'),
    marker(0x0150ff, 'spawn_wheel_small'), marker(0x0250ff, 'spawn_wheel_tiny'),
    marker(0x2d2eac, 'spawn_rock'), marker(0x0a50ff, 'spawn_physicsstructure'),
    marker(0xc999ff, 'spawn_hanging_prop'), scene(0x7868ff, 'load_puzzleroom'),
    scene(0x70d79e, 'load_gunpowderpool_01'), scene(0x70d79f, 'load_gunpowderpool_02'),
    scene(0x70d7a0, 'load_gunpowderpool_03'), scene(0x70d7a1, 'load_gunpowderpool_04'),
    active(0x33934c, 'spawn_shopitem'), active(0xb09016, 'spawn_meditation_cube'),
    marker(0x00855c, 'spawn_receptacle'), marker(0xb1ff99, 'spawn_tower_short'),
    marker(0x5c8550, 'spawn_tower_tall'), marker(0x227fff, 'spawn_beam_low'),
    marker(0x8228ff, 'spawn_beam_low_flipped'), marker(0x0098ba, 'spawn_beam_steep'),
    marker(0x7600a9, 'spawn_beam_steep_flipped'),
  ];
  const FUNGICAVE_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), active(0x400000, 'spawn_robots'), active(0x0000ff, 'spawn_nest'),
    marker(0x30b3b0, 'spawn_physics_fungus'),
  ];
  const FUNGIFOREST_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), active(0x0000ff, 'spawn_nest'), marker(0x30b3b0, 'spawn_physics_fungus'),
    marker(0x30b3f0, 'spawn_physics_acid_fungus'), marker(0x80ff5a, 'spawn_vines'),
    marker(0x6a8d79, 'spawn_fungitrap'),
  ];
  const LAKE_DEEP_SPAWNS: Spawn[] = [];
  const LIQUIDCAVE_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), marker(0x00ac64, 'load_background_panel_big'),
    active(0x967878, 'spawn_lasergun'), marker(0x80ff5a, 'spawn_vines'), active(0xc88dab, 'spawn_statues'),
  ];
  const MEAT_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), marker(0x55af8c, 'spawn_skulls'), marker(0x4c63e1, 'spawn_cyst'),
    marker(0x80ff5a, 'spawn_vines'), active(0xd97f7f, 'spawn_mouth'), marker(0xc999ff, 'spawn_hanging_prop'),
  ];
  const PYRAMID_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), marker(0x808000, 'spawn_statues'), scene(0x00ac64, 'load_pixel_scene4'),
    marker(0xc8c800, 'spawn_lamp2'), active(0x400080, 'spawn_large_enemies'),
    active(0xc8001a, 'spawn_ghost_crystal'), marker(0x82ff5a, 'spawn_crawlers'),
    marker(0x647d7d, 'spawn_pressureplates'), marker(0x649b7d, 'spawn_doors'),
    active(0xa07864, 'spawn_scavengers'), scene(0x00ac33, 'load_pixel_scene3'),
    active(0xffcd2a, 'spawn_scorpions'), marker(0x905ecb, 'spawn_reward_wands'),
    marker(0x905ecc, 'spawn_boss_limbs_trigger'),
  ];
  const RAINFOREST_DARK_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), active(0x400000, 'spawn_scavengers'), active(0x400080, 'spawn_large_enemies'),
    marker(0xc8c800, 'spawn_lamp2'), scene(0x00ac64, 'load_pixel_scene4'), marker(0x80ff5a, 'spawn_vines'),
    active(0x943030, 'spawn_dragonspot'), marker(0x4c63e0, 'spawn_root_grower'),
    marker(0x806326, 'spawn_tree'),
  ];
  const RAINFOREST_OPEN_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), active(0x400000, 'spawn_scavengers'), active(0x400080, 'spawn_large_enemies'),
    marker(0xc8c800, 'spawn_lamp2'), scene(0x00ac64, 'load_pixel_scene4'), marker(0x80ff5a, 'spawn_vines'),
    active(0x943030, 'spawn_dragonspot'), marker(0x4c63e0, 'spawn_root_grower'),
    marker(0x806326, 'spawn_tree'),
  ];
  const RAINFOREST_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), active(0x400000, 'spawn_scavengers'), active(0x400080, 'spawn_large_enemies'),
    marker(0xc8c800, 'spawn_lamp2'), scene(0x00ac64, 'load_pixel_scene4'), marker(0x80ff5a, 'spawn_vines'),
    active(0x943030, 'spawn_dragonspot'), marker(0x4c63e0, 'spawn_root_grower'),
    marker(0x806326, 'spawn_tree'),
  ];
  const ROBOBASE_SPAWNS: Spawn[] = [
    marker(0x00ac64, 'load_warning_strip'), active(0x01a1fa, 'spawn_turret'),
    marker(0x80ff5a, 'spawn_vines'), marker(0xc999ff, 'spawn_hanging_prop'),
    marker(0xc78f20, 'spawn_barricade'), active(0x33934c, 'spawn_shopitem'),
    marker(0x39a760, 'spawn_lasergate_ver'),
  ];
  const ROBOT_EGG_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), marker(0x548f77, 'spawn_teleport'), marker(0x709615, 'spawn_chest'),
  ];
  const SANDCAVE_SPAWNS: Spawn[] = [
    marker(0xc8c800, 'spawn_lamp2'), marker(0xdc0060, 'spawn_props4'),
  ];
  const SNOWCASTLE_CAVERN_SPAWNS: Spawn[] = [
    marker(0xc8c800, 'spawn_lamp'), marker(0x80ff5a, 'spawn_vines'), active(0x33934c, 'spawn_shopitem'),
    marker(0xffeedd, 'init'), active(0x03deaf, 'spawn_fish'), marker(0xff2974, 'spawn_hourglass_blood'),
    marker(0xff9122, 'spawn_hourglass_master'), marker(0x216bff, 'spawn_hourglass_music_trigger'),
  ];
  const SNOWCASTLE_SPAWNS: Spawn[] = [
    marker(0xc8c800, 'spawn_lamp2'), active(0x01a1fa, 'spawn_turret'), marker(0x80ff5a, 'spawn_vines'),
    marker(0xc78f20, 'spawn_barricade'), marker(0xc022f5, 'spawn_forcefield_generator'),
    active(0xa3d900, 'spawn_brimstone'), active(0x00d982, 'spawn_vasta_or_vihta'),
    active(0x932020, 'spawn_cook'), marker(0x614630, 'load_panel_01'), marker(0x614635, 'load_panel_02'),
    marker(0x61463e, 'load_panel_03'), marker(0x614638, 'load_panel_04'), marker(0x614646, 'load_panel_07'),
    marker(0x614650, 'load_panel_08'), marker(0x614658, 'load_panel_09'),
    scene(0xc133ff, 'load_chamfer_top_r'), scene(0x8b33ff, 'load_chamfer_top_l'),
    scene(0x8824b3, 'load_chamfer_bottom_r'), scene(0x5f23ad, 'load_chamfer_bottom_l'),
    scene(0x73ffa7, 'load_chamfer_inner_top_r'), scene(0xd5ff7f, 'load_chamfer_inner_top_l'),
    scene(0x387d51, 'load_chamfer_inner_bottom_r'), scene(0x97b55b, 'load_chamfer_inner_bottom_l'),
    scene(0x44609c, 'load_pillar_filler'), scene(0x44449c, 'load_pillar_filler_tall'),
    scene(0xb03058, 'load_pod_large'), scene(0xb05830, 'load_pod_small_l'),
    scene(0xb09030, 'load_pod_small_r'), marker(0xffa659, 'load_furniture'),
    marker(0xfec390, 'load_furniture_bunk'), marker(0x4c63e0, 'spawn_root_grower'),
    marker(0x4cacab, 'spawn_forge_check'), marker(0x2a78ff, 'spawn_drill_laser'),
  ];
  const SNOWCAVE_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), scene(0x00ac33, 'load_pixel_scene3'), scene(0x00ac64, 'load_pixel_scene4'),
    scene(0x4691c7, 'load_puzzle_capsule'), scene(0x3691d7, 'load_puzzle_capsule_b'),
    scene(0x55af4b, 'load_altar'), marker(0x23b9c3, 'spawn_altar_torch'), marker(0x55af8c, 'spawn_skulls'),
    active(0xf516e3, 'spawn_scavenger_party'), marker(0xffc84e, 'spawn_acid'),
    scene(0x7285c4, 'load_acidtank_right'), scene(0x9472c4, 'load_acidtank_left'),
    marker(0x504600, 'spawn_stones'), scene(0xc800ff, 'load_pixel_scene_alt'),
    active(0x33934c, 'spawn_shopitem'), marker(0x80ff5a, 'spawn_vines'),
    marker(0x434040, 'spawn_burning_barrel'), active(0xb4a00a, 'spawn_fish'),
    marker(0xaa42ff, 'spawn_electricity_trap'), active(0x366178, 'spawn_buried_eye_teleporter'),
    marker(0x876543, 'spawn_statue_hand'), marker(0x00855c, 'spawn_receptacle'),
  ];
  const SNOWCHASM_SPAWNS: Spawn[] = [
    active(0x33934c, 'spawn_shopitem'), active(0xd0d0b4, 'spawn_treasure'),
    active(0x41704d, 'spawn_specialshop'), active(0x235a15, 'spawn_music_machine'), marker(0xffeedd, 'init'),
  ];
  const TEMPLES_COMMON_SPAWNS: Spawn[] = [
    marker(0x805000, 'spawn_cloud_trap'), marker(0x397780, 'load_floor_rubble'),
    marker(0x00ffa0, 'load_floor_rubble_l'), marker(0x1ca7ff, 'load_floor_rubble_r'),
    marker(0xffeed1, 'spawn_puzzle_watchtower'), marker(0xffeeda, 'spawn_puzzle_barren'),
    marker(0xffeedb, 'spawn_puzzle_potion_mimics'), marker(0xffeedc, 'spawn_puzzle_darkness'),
    active(0xffeedd, 'spawn_boss'), active(0xffeede, 'spawn_potion_mimic_empty'),
    active(0xffeedf, 'spawn_potion_mimic'), marker(0xffeed0, 'spawn_fish_many'),
    active(0xffeed2, 'spawn_boss_phase2_marker'), marker(0xffeed3, 'spawn_book_barren'),
    active(0xffeed4, 'spawn_potion_beer'), active(0xffeed5, 'spawn_potion_milk'),
    active(0xffeed6, 'spawn_scorpion'), marker(0xffaaaa, 'spawn_sign_left'),
    marker(0xffaadd, 'spawn_sign_right'),
  ];
  const TEMPLE_ALTAR_SPAWNS: Spawn[] = [];
  const THE_END_SPAWNS: Spawn[] = [
    active(0x33934c, 'spawn_shopitem'), active(0xbe704d, 'spawn_specialshop'),
  ];
  const THE_SKY_SPAWNS: Spawn[] = [
    active(0x33934c, 'spawn_shopitem'), active(0xbe704d, 'spawn_specialshop'),
  ];
  const TOWER_SPAWNS: Spawn[] = [
    active(0x0000ff, 'spawn_nest'), active(0xb40000, 'spawn_fungi'), marker(0x80ff5a, 'spawn_vines'),
    marker(0x55af8c, 'spawn_skulls'), active(0x55ff8c, 'spawn_chest'), active(0x33934c, 'spawn_shopitem'),
  ];
  const VAULT_FROZEN_SPAWNS: Spawn[] = [
    active(0x400000, 'spawn_robots'), scene(0x00ac64, 'load_pixel_scene4'), active(0x01a1fa, 'spawn_turret'),
    marker(0x80ff5a, 'spawn_vines'), marker(0x504b64, 'spawn_machines'), scene(0xbe8246, 'spawn_pipes_hor'),
    scene(0xbe8264, 'spawn_pipes_turn_right'), scene(0xbe8282, 'spawn_pipes_turn_left'),
    scene(0xbe82a0, 'spawn_pipes_ver'), scene(0xbe82be, 'spawn_pipes_cross'),
    marker(0xc78f20, 'spawn_barricade'),
  ];
  const VAULT_SPAWNS: Spawn[] = [
    scene(0x692e94, 'load_pixel_scene_wide'), scene(0x822e5b, 'load_pixel_scene_tall'),
    marker(0x00ac64, 'load_warning_strip'), active(0x01a1fa, 'spawn_turret'),
    marker(0x80ff5a, 'spawn_vines'), marker(0x504b64, 'spawn_machines'),
    marker(0xc999ff, 'spawn_hanging_prop'), scene(0xbe8246, 'spawn_pipes_hor'),
    scene(0xbe8264, 'spawn_pipes_turn_right'), scene(0xbe8282, 'spawn_pipes_turn_left'),
    scene(0xbe82a0, 'spawn_pipes_ver'), scene(0xbe82be, 'spawn_pipes_cross'),
    scene(0x2e8246, 'spawn_pipes_big_hor'), scene(0x2e8264, 'spawn_pipes_big_turn_right'),
    scene(0x2e8282, 'spawn_pipes_big_turn_left'), scene(0x2e82a0, 'spawn_pipes_big_ver'),
    scene(0x5c73da, 'spawn_stains'), scene(0x5c73db, 'spawn_stains_ceiling'),
    marker(0xc78f20, 'spawn_barricade'), marker(0x4a107d, 'load_pillar'),
    marker(0x7b59ab, 'load_pillar_base'), scene(0x40ffce, 'load_catwalk'),
    marker(0xbf4c86, 'spawn_apparatus'), marker(0xaa42ff, 'spawn_electricity_trap'),
    active(0x33934c, 'spawn_shopitem'), scene(0xacf14b, 'spawn_laser_trap'),
    active(0xa45aff, 'spawn_lab_puzzle'),
  ];
  const WANDCAVE_SPAWNS: Spawn[] = [
    marker(0x805000, 'spawn_cloud_trap'), marker(0x397780, 'load_floor_rubble'),
    marker(0x00ffa0, 'load_floor_rubble_l'), marker(0x1ca7ff, 'load_floor_rubble_r'),
  ];
  const WATCHTOWER_SPAWNS: Spawn[] = [
    active(0xaaff00, 'spawn_small_enemies2'), active(0xffaa00, 'spawn_big_enemies2'),
  ];
  const WIZARDCAVE_SPAWNS: Spawn[] = [
    marker(0xffeedd, 'init'), marker(0x808000, 'spawn_statues'), scene(0x00ac33, 'load_pixel_scene3'),
    scene(0x00ac64, 'load_pixel_scene4'), scene(0x97ab00, 'load_pixel_scene5'),
    scene(0xc9d959, 'load_pixel_scene5b'), marker(0xc8c800, 'spawn_lamp2'),
    active(0x400080, 'spawn_large_enemies'), active(0xc8001a, 'spawn_ghost_crystal'),
    marker(0x82ff5a, 'spawn_crawlers'), marker(0x647d7d, 'spawn_pressureplates'),
    marker(0x649b7d, 'spawn_doors'), active(0xa07864, 'spawn_scavengers'),
    active(0xffcd2a, 'spawn_scorpions'), marker(0x2d1e5a, 'spawn_bones'), scene(0x782060, 'load_beam'),
    marker(0x783060, 'load_background_scene'), marker(0x378ec4, 'load_small_background_scene'),
    scene(0x786460, 'load_cavein'), marker(0x80ff5a, 'spawn_vines'), marker(0x535988, 'spawn_statue_back'),
    active(0x33934c, 'spawn_shopitem'),
  ];
  const BIOME_SPAWN_FUNCTION_MAP: Record<string, Spawn[]> = {
    general: DEFAULT_SPAWNS.slice(),
    coalmine: DEFAULT_SPAWNS.concat(COALMINE_SPAWNS),
    coalmine_alt: DEFAULT_SPAWNS.concat(COALMINE_ALT_SPAWNS),
    excavationsite: DEFAULT_SPAWNS.concat(EXCAVATIONSITE_SPAWNS),
    snowcave: DEFAULT_SPAWNS.concat(SNOWCAVE_SPAWNS),
    snowcastle: DEFAULT_SPAWNS.concat(SNOWCASTLE_SPAWNS),
    rainforest: DEFAULT_SPAWNS.concat(RAINFOREST_SPAWNS),
    rainforest_open: DEFAULT_SPAWNS.concat(RAINFOREST_OPEN_SPAWNS),
    rainforest_dark: DEFAULT_SPAWNS.concat(RAINFOREST_DARK_SPAWNS),
    vault: DEFAULT_SPAWNS.concat(VAULT_SPAWNS),
    vault_frozen: DEFAULT_SPAWNS.concat(VAULT_FROZEN_SPAWNS),
    crypt: DEFAULT_SPAWNS.concat(CRYPT_SPAWNS),
    pyramid: DEFAULT_SPAWNS.concat(PYRAMID_SPAWNS),
    fungicave: DEFAULT_SPAWNS.concat(FUNGICAVE_SPAWNS),
    fungiforest: DEFAULT_SPAWNS.concat(FUNGIFOREST_SPAWNS),
    wandcave: DEFAULT_SPAWNS.concat(WANDCAVE_SPAWNS),
    wizardcave: DEFAULT_SPAWNS.concat(WIZARDCAVE_SPAWNS),
    liquidcave: DEFAULT_SPAWNS.concat(LIQUIDCAVE_SPAWNS),
    robobase: DEFAULT_SPAWNS.concat(ROBOBASE_SPAWNS),
    sandcave: DEFAULT_SPAWNS.concat(SANDCAVE_SPAWNS),
    winter_caves: DEFAULT_SPAWNS.concat(SNOWCHASM_SPAWNS),
    clouds: DEFAULT_SPAWNS.slice(),
    the_sky: DEFAULT_SPAWNS.concat(THE_SKY_SPAWNS),
    the_end: DEFAULT_SPAWNS.concat(THE_END_SPAWNS),
    temple_altar: DEFAULT_SPAWNS.slice(),
    meat: DEFAULT_SPAWNS.concat(MEAT_SPAWNS),
    lake_deep: DEFAULT_SPAWNS.slice(),
    solid_wall_tower_1: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    solid_wall_tower_2: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    solid_wall_tower_3: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    solid_wall_tower_4: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    solid_wall_tower_5: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    solid_wall_tower_6: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    solid_wall_tower_7: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    solid_wall_tower_8: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    solid_wall_tower_9: DEFAULT_SPAWNS.concat(TOWER_SPAWNS),
    snowcastle_cavern: DEFAULT_SPAWNS.concat(SNOWCASTLE_CAVERN_SPAWNS),
    excavationsite_cube_chamber: DEFAULT_SPAWNS.concat(EXCAVATIONSITE_CUBE_CHAMBER_SPAWNS),
    robot_egg: DEFAULT_SPAWNS.concat(ROBOT_EGG_SPAWNS),
    biome_watchtower: DEFAULT_SPAWNS.concat(TEMPLES_COMMON_SPAWNS, WATCHTOWER_SPAWNS),
    biome_barren: DEFAULT_SPAWNS.concat(TEMPLES_COMMON_SPAWNS),
    biome_potion_mimics: DEFAULT_SPAWNS.concat(TEMPLES_COMMON_SPAWNS),
    biome_darkness: DEFAULT_SPAWNS.concat(TEMPLES_COMMON_SPAWNS),
    biome_boss_sky: DEFAULT_SPAWNS.concat(TEMPLES_COMMON_SPAWNS),
  };
  return {
    BIOME_SPAWN_FUNCTION_MAP, BLOCK_DEFAULT_SPAWNS, CLOUDS_SPAWNS, COALMINE_ALT_SPAWNS, COALMINE_SPAWNS,
    CRYPT_SPAWNS, DEFAULT_SPAWNS, EXCAVATIONSITE_CUBE_CHAMBER_SPAWNS, EXCAVATIONSITE_SPAWNS,
    FUNGICAVE_SPAWNS, FUNGIFOREST_SPAWNS, LAKE_DEEP_SPAWNS, LIQUIDCAVE_SPAWNS, MEAT_SPAWNS, PYRAMID_SPAWNS,
    RAINFOREST_DARK_SPAWNS, RAINFOREST_OPEN_SPAWNS, RAINFOREST_SPAWNS, ROBOBASE_SPAWNS, ROBOT_EGG_SPAWNS,
    SANDCAVE_SPAWNS, SNOWCASTLE_CAVERN_SPAWNS, SNOWCASTLE_SPAWNS, SNOWCAVE_SPAWNS, SNOWCHASM_SPAWNS,
    TEMPLES_COMMON_SPAWNS, TEMPLE_ALTAR_SPAWNS, THE_END_SPAWNS, THE_SKY_SPAWNS, TOWER_SPAWNS,
    VAULT_FROZEN_SPAWNS, VAULT_SPAWNS, WANDCAVE_SPAWNS, WATCHTOWER_SPAWNS, WIZARDCAVE_SPAWNS,
  };
}
