/*! Adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm, MIT. See ../wands/LICENSE.txt. */
// Paths are shared strings. Each call constructs fresh mutable records, including
// identical rows in different pools. Rainforest and its open area share one pool.
type Member = { min_count: number; max_count: number; entity: string };
type Group = (string | Member)[];
type Enemy = {
  prob: number; min_count: number; max_count: number; entity?: string; entities?: Group;
  ngpluslevel?: number; spawn_check?: string; offset_x?: number;
};
type EnemyPools = Record<string, Enemy[]>;

const paths = [
  '', 'scavenger_grenade', 'scavenger_smg', 'drunk/scavenger_grenade', 'drunk/scavenger_smg',
  'wizard_hearty', 'scavenger_leader', 'shotgunner', 'tank_super', 'wizard_swapper', 'wizard_neutral',
  'tank', 'wizard_dark', 'wizard_tele', 'wizard_twitchy', 'tank_rocket', 'drone_shield', 'thundermage',
  'scavenger_heal', 'fungus', 'fungus_big', 'slimeshooter', 'wizard_weaken', 'acidshooter',
  'scavenger_clusterbomb', 'coward', 'drunk/scavenger_heal', 'necrobot_super', 'miner_santa', 'miner',
  'sniper', 'thundermage_big', 'necrobot', 'wizard_homing', 'frog', 'scavenger_invis', 'wizard_poly',
  'wizard_returner', 'wraith_glowing', 'drunk/shotgunner', 'miner_weak', 'alchemist', 'giantshooter',
  'thunderskull', 'failed_alchemist', 'weakspirit', 'sniper_hell', 'drunk/miner', 'drunk/scavenger_leader',
  'lukki/lukki', 'rainforest/scavenger_poison', 'rainforest/scavenger_clusterbomb', 'lukki/lukki_dark',
  'vault/roboguard', 'vault/scavenger_glue', 'vault/healerdrone_physics', 'scorpion', 'shotgunner_weak',
  'firemage_weak', 'worm', 'shaman', 'frog_big', 'rat', 'blob', 'icemage', 'drone_lasership',
  'shotgunner_hell', 'drunk/sniper', 'rainforest/shooterflower', 'rainforest/fungus', 'spearbot', 'lurker',
  'vault/coward', 'wraith', 'scavenger_poison', 'ethereal_being', 'slimeshooter_weak', 'fireskull',
  'slimespirit', 'confusespirit', 'iceskull', 'necromancer', 'phantom_a', 'phantom_b',
  'enlightened_alchemist', 'lukki/lukki_longleg', 'rainforest/bloom', 'rainforest/scavenger_leader',
  'crypt/skullfly', 'scavenger_shield', 'vault/scavenger_smg', 'vault/scavenger_grenade',
  'vault/scavenger_leader', 'vault/missilecrab', 'vault/icer', 'vault/turret_right', 'vault/turret_left',
  'crypt/phantom_a', 'crypt/phantom_b', 'fungus_giga', 'longleg', 'acidshooter_weak', 'giantshooter_weak',
  'zombie', 'miner_fire', 'firebug', 'bigfirebug', 'scavenger_mine', 'firemage', 'ant', 'tentacler',
  'tentacler_small', 'worm_big', 'monk', 'easter/sniper', 'fish_large', 'drunk/scavenger_clusterbomb',
  'healerdrone_physics', 'rainforest/scavenger_smg', 'rainforest/scavenger_grenade', 'rainforest/coward',
  'rainforest/scavenger_mine', 'vault/drone_physics', 'vault/lasershooter', 'vault/assassin',
  'vault/tentacler', 'vault/tentacler_small', 'vault/acidshooter', 'vault/blob', 'vault/bigzombie',
  'vault/scavenger_mine', 'vault/sniper', 'vault/flamer', 'vault/thunderskull', 'vault/firemage',
  'vault/thundermage', 'vault/scavenger_heal', 'vault/tank_rocket', 'vault/tank_super', 'crypt/skullrat',
  'crypt/tentacler', 'crypt/tentacler_small', 'crypt/acidshooter', 'crypt/crystal_physics',
  'failed_alchemist_b', 'ghost', 'wraith_storm', 'fish', 'berserkspirit', 'basebot_sentry', 'basebot_hidden',
  'basebot_neutralizer', 'basebot_soldier', 'meatmaggot', 'skullrat', 'skullfly', 'zombie_weak', 'bat',
  'goblin_bomb', 'bigbat', 'bigzombie', 'maggot', 'roboguard', 'drone_physics', 'assassin', 'worm_tiny',
  'giant', 'scavenger_glue', 'wand_ghost', 'statue_physics', 'turret_right', 'turret_left', 'rainforest/fly',
  'rainforest/scavenger_heal', 'rainforest/flamer', 'rainforest/sniper', 'lukki/lukki_creepy_long',
  'vault/wizard_dark', 'vault/maggot', 'vault/tank', 'crypt/necromancer', 'crypt/maggot',
  'crypt/failed_alchemist', 'crypt/thundermage', 'crypt/worm', 'crypt/worm_skull', 'crypt/wizard_tele',
  'crypt/wizard_dark', 'crypt/wizard_poly', 'crypt/wizard_returner', 'crypt/wizard_neutral', 'crypt/barfer',
  'crypt/enlightened_alchemist', 'necromancer_shop', 'ghoul', 'ultimate_killer', 'skycrystal_physics', 'eel',
  'the_end/gazer', 'the_end/spitmonster', 'the_end/bloodcrystal_physics', 'the_end/worm_end',
  'the_end/skygazer', 'the_end/spearbot', 'the_end/skycrystal_physics', 'the_end/worm_skull', 'flamer',
  'roboguard_big', 'robobase/healerdrone_physics', 'robobase/drone_shield', 'robobase/tank_super', 'barfer',
  'miner_hell', 'bloodcrystal_physics', 'deer', 'duck', 'elk', 'sheep', 'wolf', 'drunk/miner_weak',
  'drunk/miner_fire',
  // Structures, props and other non-animal entries.
  'items/easter/beer_bottle', 'buildings/hpcrystal', 'projectiles/mine', 'buildings/arrowtrap_right',
  'buildings/arrowtrap_left', 'buildings/flynest', 'buildings/ghost_crystal', 'buildings/spidernest',
  'buildings/lukki_eggs', 'buildings/firetrap_right', 'buildings/thundertrap_right',
  'buildings/spittrap_right', 'buildings/firetrap_left', 'buildings/thundertrap_left',
  'buildings/spittrap_left', 'buildings/firebugnest', 'buildings/physics_cocoon', 'buildings/snowcrystal',
  'props/statues/statue_rock_01', 'props/statues/statue_rock_02', 'props/statues/statue_rock_03',
  'props/statues/statue_rock_04', 'props/statues/statue_rock_05', 'props/statues/statue_rock_06',
  'props/statues/statue_rock_07', 'props/statues/statue_rock_08', 'props/statues/statue_rock_09',
  'props/statues/statue_rock_10', 'props/statues/statue_rock_11', 'props/statues/statue_rock_12',
  'buildings/statue_trap_right', 'buildings/statue_trap_left', 'buildings/wallmouth', 'buildings/walleye',
];
for (let i = 1; i < paths.length; i++)
  paths[i] = (i < 221 ? 'data/entities/animals/' : 'data/entities/') + paths[i] + '.xml';

function enemy(prob: number, id: number, max_count = 1, min_count = 1) {
  return { prob, min_count, max_count, entity: paths[id] };
}
function none(prob: number) {
  return { prob, min_count: 0, max_count: 0, entity: '' };
}
function member(id: number, min_count: number, max_count: number) {
  return { min_count, max_count, entity: paths[id] };
}
function group(prob: number, entities: Group, max_count = 1, min_count = 1) {
  return { prob, min_count, max_count, entities };
}
function ngPlus(prob: number, id: number, ngpluslevel: number, max_count = 1, min_count = 1) {
  return { prob, min_count, max_count, entity: paths[id], ngpluslevel };
}
function season(prob: number, id: number, spawn_check: string, max_count = 1, min_count = 1) {
  return { prob, min_count, max_count, entity: paths[id], spawn_check };
}
function offset(prob: number, id: number, offset_x: number, max_count = 1, min_count = 1) {
  return { prob, min_count, max_count, offset_x, entity: paths[id] };
}

export function createEnemies() {
  const coalmine: EnemyPools = {
    small: [
      none(0.1), enemy(0.5, 156, 2), enemy(0.1, 76), enemy(0.2, 100, 3), enemy(0.25, 40, 2), enemy(0.1, 57),
    ],
    big: [
      none(0.7), enemy(0.2, 58), enemy(0.01, 59), enemy(0.2, 100, 10, 5),
      group(0.1, [paths[40], paths[40], paths[57]]), season(0.3, 28, 'christmas', 2), enemy(0.2, 57),
      enemy(0.1, 101), enemy(0.08, 102), enemy(0.09, 77), season(0.3, 28, 'christmas', 2), enemy(0.02, 60),
      ngPlus(0.1, 16, 2),
    ],
    unique: [
      none(0), enemy(0.5, 76, 3), enemy(0.3, 101, 2), enemy(0.1, 102),
    ],
    unique2: [
      none(1.5), season(0.5, 28, 'christmas'), enemy(0.85, 57), enemy(0.5, 40, 2, 2), enemy(0.5, 76),
    ],
    unique3: [
      none(0), enemy(0.7, 58), enemy(0.3, 41), enemy(0.1, 17),
    ],
    fungi: [
      none(0.5), enemy(0.5, 19), enemy(0.05, 20),
    ],
    nest: [
      enemy(0.5, 226), enemy(0.5, 0),
    ],
  };
  const coalmine_alt: EnemyPools = {
    small: [
      none(1), enemy(0.4, 103, 2), enemy(0.1, 21), enemy(0.2, 34, 3), enemy(0.3, 40, 2, 2),
      enemy(0.1, 104, 2, 2), enemy(0.1, 7), ngPlus(0.1, 12, 1),
    ],
    big: [
      none(1.7), enemy(0.2, 58), enemy(0.01, 59), group(0.1, [paths[29], paths[29], paths[7]]),
      enemy(0.12, 7), enemy(0.1, 23), enemy(0.08, 42), enemy(0.09, 77), enemy(0.2, 34, 5, 3),
      enemy(0.13, 61), group(0.05, [paths[34], paths[34], paths[61]]), season(0.3, 28, 'christmas', 2),
      enemy(0.1, 60), ngPlus(0.02, 16, 2), ngPlus(0.1, 24, 1),
    ],
    unique: [
      none(0), enemy(0.5, 21, 3), enemy(0.3, 23, 2), enemy(0.1, 42),
    ],
    unique2: [
      none(1.5), season(0.5, 28, 'christmas'), enemy(0.5, 7), enemy(0.5, 29, 2, 2), enemy(0.5, 21),
    ],
    unique3: [
      none(0), enemy(1, 58), enemy(0.1, 17),
    ],
    fungi: [
      none(0.5), enemy(0.5, 19),
    ],
    nest: [
      enemy(0.5, 226), enemy(0.5, 0),
    ],
  };
  const excavationsite: EnemyPools = {
    small: [
      none(0.55), enemy(0.2, 105, 3), enemy(0.2, 62, 4), enemy(0.1, 21), enemy(0.3, 29, 2), enemy(0.3, 7),
      enemy(0.2, 157, 5, 2), enemy(0.08, 106), enemy(0.2, 158, 2), ngPlus(0.1, 5, 2), enemy(0.01, 78),
    ],
    big: [
      none(0.98), group(0.1, [paths[29], paths[7]], 2), enemy(0.2, 7), enemy(0.05, 104), enemy(0.1, 21, 2),
      enemy(0.09, 77), enemy(0.2, 159), enemy(0.02, 107), season(0.3, 28, 'christmas', 2),
      enemy(0.2, 105, 4, 2), enemy(0.08, 106), enemy(0.08, 41), ngPlus(0.1, 8, 1),
    ],
    unique: [
      none(0), enemy(0.5, 21, 3), enemy(0.3, 23, 2), enemy(0.1, 42),
    ],
    unique2: [
      none(0.5), season(0.5, 28, 'christmas'), enemy(0.5, 7),
    ],
    unique3: [
      none(0), enemy(1, 108), enemy(0.1, 17),
    ],
    nest: [
      enemy(0.5, 236), enemy(0.5, 0),
    ],
  };
  const fungicave: EnemyPools = {
    small: [
      none(0.2), enemy(0.3, 103, 3), enemy(0.1, 21, 2), enemy(0.4, 62, 3), enemy(0.3, 19, 3),
      enemy(0.05, 23, 2), enemy(0.1, 109, 2), enemy(0.1, 63, 4, 2), enemy(0.09, 110, 2), enemy(0.11, 111, 2),
      group(0.08, [paths[111], paths[110]]), enemy(0.1, 13, 2), enemy(0.1, 12), enemy(0.07, 9),
      enemy(0.1, 35), group(0.05, [paths[34], paths[34], paths[61]]),
    ],
    big: [
      none(0.7), enemy(0.05, 17, 2), enemy(0.4, 19, 3), enemy(0.2, 23, 2), enemy(0.1, 42),
      enemy(0.1, 63, 5, 3), enemy(0.05, 160), enemy(0.05, 36), enemy(0.1, 161), enemy(0.2, 41),
      enemy(0.04, 20), enemy(0.04, 10), enemy(0.06, 14), group(0.01, [member(19, 1, 3), member(20, 1, 1)]),
      ngPlus(0.1, 16, 2), enemy(0.01, 78), enemy(0.01, 79),
    ],
    robots: [
      none(0.5), enemy(0.5, 162), enemy(0.5, 163, 2), enemy(0.01, 164),
    ],
    nest: [
      enemy(0.5, 226), enemy(0.5, 228),
    ],
  };
  const snowcave: EnemyPools = {
    small: [
      none(0.1), enemy(0.2, 7, 2), enemy(0.1, 21, 2), enemy(0.5, 62, 4), enemy(0.1, 80), enemy(0.07, 1, 2),
      enemy(0.07, 2, 2), group(0.05, [paths[2], paths[1]]), enemy(0.1, 30), enemy(0.05, 11), enemy(0.01, 15),
      { prob: 0.09, min_count: 1, max_count: 1, ngpluslevel: 1, entity: paths[17] },
      { prob: 0.09, min_count: 1, max_count: 1, ngpluslevel: 2, entity: paths[31] },
    ],
    big: [
      none(0.3), enemy(0.15, 17),
      { prob: 0.08, min_count: 1, max_count: 1, ngpluslevel: 1, entity: paths[31] }, enemy(0.05, 112),
      enemy(0.01, 59), enemy(0.05, 165, 3), enemy(0.4, 80, 3), enemy(0.2, 166), enemy(0.04, 64),
      group(0.2, [member(30, 1, 1), member(7, 0, 2)]), enemy(0.2, 1, 3, 2), enemy(0.2, 2, 3, 2),
      group(0.1, [member(2, 1, 2), member(1, 1, 2)], 2),
      { prob: 0.02, min_count: 1, max_count: 1, ngpluslevel: 1, entities: [member(2, 1, 1), member(1, 1, 2), member(25, 0, 1)] },
      enemy(0.1, 11), enemy(0.03, 15), group(0.05, [member(2, 1, 3), member(1, 1, 3), paths[6]]),
      enemy(0.01, 113), enemy(0.01, 10), enemy(0.05, 43), enemy(0.1, 167, 4, 2), ngPlus(0.05, 16, 2),
      ngPlus(0.05, 222, 1), season(0.01, 114, 'august24', 2),
    ],
    scavenger_party: [
      group(1, [member(2, 1, 3), member(1, 1, 3), member(25, 0, 1), paths[6]]),
    ],
    unique: [
      none(0), enemy(1, 11), enemy(0.1, 15), enemy(0.001, 8), enemy(0.1, 13), enemy(0.1, 12), enemy(0.07, 9),
      enemy(0.1, 81),
    ],
    unique2: [
      none(0), enemy(0.6, 1, 2), enemy(0.6, 2, 2), enemy(0.5, 30),
    ],
    fish: [
      enemy(1, 115, 4, 3), enemy(5, 0),
    ],
  };
  const wandcave: EnemyPools = {
    small: [
      none(0.3), enemy(0.1, 168, 2),
    ],
    big: [
      none(0.3), enemy(0.1, 169), enemy(0.2, 82), enemy(0.2, 83), enemy(0.09, 81), enemy(0.09, 37),
      enemy(0.08, 10), enemy(0.04, 5), enemy(0.01, 38), enemy(0.02, 84), enemy(0.02, 44),
      ngPlus(0.01, 45, 1),
    ],
  };
  const snowcastle: EnemyPools = {
    small: [
      none(0.2), group(0.1, [paths[1], paths[2]], 2), group(0.1, [member(1, 1, 2), member(2, 0, 2)], 2),
      enemy(0.1, 30), enemy(0.1, 29, 2), enemy(0.1, 7, 2), enemy(0.05, 11, 2), enemy(0.01, 15, 2),
      enemy(0.002, 8, 2), enemy(0.04, 18), enemy(0.05, 65), ngPlus(0.1, 8, 1), ngPlus(0.1, 6, 2),
      group(0.1, [member(1, 0, 1), member(2, 1, 2), member(25, 0, 1)]), ngPlus(0.1, 66, 1),
      ngPlus(0.1, 46, 2),
      { prob: 1.1, min_count: 1, max_count: 2, entities: [paths[3], paths[4]], spawn_check: 'jussi' },
      { prob: 1.1, min_count: 1, max_count: 2, entities: [member(3, 1, 2), member(4, 0, 2)], spawn_check: 'jussi' },
      season(1.1, 67, 'jussi'), season(1.1, 47, 'jussi', 2), season(1.1, 39, 'jussi', 2),
      season(1.05, 221, 'jussi', 2), season(1.01, 221, 'jussi', 2), season(1.002, 221, 'jussi', 2),
      season(1.04, 26, 'jussi'), season(1.05, 221, 'jussi'), season(1.1, 221, 'jussi'),
      { prob: 1.1, min_count: 1, max_count: 1, entities: [member(3, 0, 1), member(4, 1, 2)], spawn_check: 'jussi' },
    ],
    big: [
      none(0.3), group(0.1, [paths[6], member(1, 1, 3), member(2, 1, 3)]),
      { prob: 0.1, min_count: 1, max_count: 1, ngpluslevel: 1, entities: [paths[6], member(1, 1, 2), member(2, 1, 2), member(25, 1, 2)] },
      enemy(0.1, 11), enemy(0.03, 15), enemy(0.04, 18), enemy(0.005, 8),
      group(0.02, [paths[24], member(1, 1, 3), member(2, 1, 3), member(18, 1, 1)]), enemy(0.1, 65, 3),
      ngPlus(0.04, 16, 1), group(0.04, [paths[25], member(1, 1, 2), member(2, 1, 2)]), ngPlus(0.05, 222, 1),
      ngPlus(0.075, 32, 2), ngPlus(0.04, 27, 3),
      { prob: 2.1, min_count: 1, max_count: 1, entities: [paths[48], member(3, 1, 3), member(4, 1, 3)], spawn_check: 'jussi' },
      { prob: 2.1, min_count: 1, max_count: 1, ngpluslevel: 1, entities: [paths[48], member(3, 1, 2), member(4, 1, 2)], spawn_check: 'jussi' },
      season(2.04, 26, 'jussi'),
      { prob: 2.02, min_count: 1, max_count: 1, entities: [paths[116], member(3, 1, 3), member(4, 1, 3), member(26, 1, 1)], spawn_check: 'jussi' },
    ],
    unique: [
      none(0), enemy(1, 11), enemy(0.1, 15), enemy(0.002, 8), enemy(0.08, 117),
    ],
    unique2: [
      none(0), enemy(0.6, 1, 3), enemy(0.6, 2, 3), enemy(0.5, 30), enemy(0.01, 18),
      season(2.6, 3, 'jussi', 3), season(2.6, 4, 'jussi', 3), season(2.5, 67, 'jussi'),
      season(2.01, 26, 'jussi'),
    ],
    turret: [
      none(0.5), enemy(0.1, 170), enemy(0.1, 171),
    ],
  };
  const rainforest: EnemyPools = {
    small: [
      none(0.5), enemy(0.3, 172, 4, 2), enemy(0.09, 85), enemy(0.09, 49), enemy(0.1, 68, 2), enemy(0.09, 50),
      enemy(0.09, 51), enemy(0.2, 223), enemy(0.1, 86), enemy(0.01, 60, 3), enemy(0.06, 14, 3),
      group(0.05, [paths[118], paths[119], paths[120]]),
    ],
    big: [
      none(0.6), enemy(0.1, 69, 3, 2), enemy(0.09, 85), enemy(0.1, 86), enemy(0.1, 121),
      group(0.05, [paths[50], paths[51]]), group(0.05, [paths[50], paths[51], paths[173]]), enemy(0.1, 223),
      enemy(0.1, 68), enemy(0.09, 49), enemy(0.03, 70), enemy(0.03, 5),
      { prob: 0.05, min_count: 1, max_count: 1, ngpluslevel: 1, entities: [paths[50], paths[51], paths[87], paths[120]] },
    ],
    unique: [
      none(1), enemy(1, 237), enemy(0.1, 223), enemy(0.1, 68),
    ],
    unique2: [
      none(1), enemy(1, 229),
    ],
    large: [
      none(0.4), enemy(0.1, 68), enemy(0.1, 69, 2), enemy(0.5, 86, 2), enemy(0.09, 85), enemy(0.09, 49),
      group(0.05, [member(51, 1, 2), member(50, 1, 2), paths[87]]), enemy(0.1, 223),
    ],
    scavengers: [
      none(0.5), group(0.5, [paths[118], paths[119]], 2), enemy(0.3, 174), enemy(0.4, 175), enemy(0.2, 87),
      enemy(0.2, 223), enemy(0.1, 121),
    ],
    nest: [
      enemy(0.5, 226), enemy(0.5, 228),
    ],
  };
  const rainforest_dark: EnemyPools = {
    small: [
      none(0.5), enemy(0.09, 176), enemy(0.09, 49), enemy(0.1, 71, 2), enemy(0.2, 52), enemy(0.01, 22, 3),
      enemy(0.06, 14, 3), enemy(0.06, 33, 3),
    ],
    big: [
      none(0.6), enemy(0.1, 69, 3, 2), enemy(0.1, 20, 3, 2), enemy(0.09, 52), enemy(0.1, 71),
      enemy(0.09, 49), enemy(0.03, 12), enemy(0.03, 5), ngPlus(0.01, 32, 1), ngPlus(0.01, 27, 2),
    ],
    unique: [
      none(1), enemy(0.1, 16), enemy(0.1, 71), enemy(0.09, 52),
    ],
    unique2: [
      none(1), enemy(1, 229), enemy(0.09, 52),
    ],
    large: [
      none(0.4), enemy(0.1, 71), enemy(0.1, 69, 2), enemy(0.5, 20, 2), enemy(0.09, 52), enemy(0.2, 88),
    ],
  };
  const vault: EnemyPools = {
    small: [
      none(0.8), enemy(0.3, 122, 2), enemy(0.1, 123), enemy(0.1, 53), enemy(0.1, 124), enemy(0.1, 125),
      enemy(0.12, 126, 2), group(0.08, [paths[126], paths[125]]), enemy(0.3, 127), enemy(0.18, 128, 5, 3),
      enemy(0.3, 129, 2), enemy(0.1, 130), group(0.08, [paths[131], paths[132]], 2), enemy(0.2, 65, 3),
      enemy(0.1, 113), enemy(0.1, 133), ngPlus(0.1, 16, 1), ngPlus(0.1, 8, 2),
      group(0.08, [paths[131], paths[72]]), enemy(0.1, 54, 3),
    ],
    big: [
      none(0.8), enemy(0.2, 134, 2), enemy(0.2, 135), enemy(0.02, 35), enemy(0.02, 89),
      group(0.1, [paths[53], paths[55]]), enemy(0.1, 177), enemy(0.07, 9), enemy(0.07, 14), enemy(0.1, 178),
      group(0.2, [member(90, 1, 3), member(91, 1, 3), member(54, 0, 3), paths[92], paths[136]], 2),
      enemy(0.1, 179), enemy(0.1, 137), enemy(0.02, 138), enemy(0.2, 93), enemy(0.05, 70),
      group(0.05, [paths[132], paths[94], paths[55]]), group(0.05, [paths[53], paths[55], paths[72]]),
      ngPlus(0.075, 32, 1), ngPlus(0.05, 27, 2),
    ],
    turret: [
      none(0.5), enemy(0.1, 95), enemy(0.1, 96),
    ],
  };
  const crypt: EnemyPools = {
    small: [
      none(0.4), enemy(0.1, 97), enemy(0.3, 139, 4, 3), enemy(0.1, 98), enemy(0.2, 88), enemy(0.1, 140, 2),
      enemy(0.15, 141, 2), group(0.1, [paths[141], paths[140]]), enemy(0.09, 180), enemy(0.1, 142),
      enemy(0.1, 143), enemy(0.05, 181), enemy(0.05, 182), ngPlus(0.1, 33, 1), ngPlus(0.1, 22, 1),
      ngPlus(0.01, 45, 1),
    ],
    big: [
      none(0.4), enemy(0.01, 183), enemy(0.01, 184), enemy(0.1, 142), enemy(0.1, 97), enemy(0.05, 185),
      enemy(0.2, 88), enemy(0.3, 139, 3, 2), enemy(0.1, 98), group(0.1, [paths[98], paths[97]]),
      enemy(0.1, 143), enemy(0.1, 186, 2), enemy(0.1, 187), enemy(0.1, 188), enemy(0.1, 189),
      enemy(0.07, 190), enemy(0.05, 5), enemy(0.07, 9), enemy(0.07, 191), enemy(0.07, 73), enemy(0.07, 38),
      enemy(0.07, 192), enemy(0.1, 144), ngPlus(0.02, 193, 2), ngPlus(0.1, 194, 1, 3, 2),
    ],
    scorpions: [
      enemy(0.7, 0), enemy(0.3, 56),
    ],
    unique: [
      none(0.5), offset(1.5, 224, 2), offset(0.5, 230, 2), offset(0.2, 231, 2), offset(0.2, 232, 2),
    ],
    large: [
      none(0.5), offset(1.5, 225, 1), offset(0.5, 233, 1), offset(0.2, 234, 1), offset(0.2, 235, 1),
    ],
    ghost_crystal: [
      none(0.5), group(1, [member(145, 1, 3), paths[227]]),
    ],
    scavengers: [
      none(0.5), group(0.2, [paths[2], paths[1]], 3), enemy(0.1, 6), enemy(0.1, 24), enemy(0.05, 74),
    ],
  };
  const vault_frozen: EnemyPools = {
    small: [
      none(0.8), enemy(0.4, 122, 2), enemy(0.1, 123), enemy(0.1, 53), enemy(0.1, 124), enemy(0.3, 127),
      enemy(0.18, 128, 5, 3), enemy(0.3, 129, 2), enemy(0.1, 130), enemy(0.1, 35), enemy(0.1, 94),
      enemy(0.08, 64), enemy(0.1, 133), enemy(0.05, 89), enemy(0.002, 195), enemy(0.07, 14), enemy(0.07, 10),
      enemy(0.09, 16), enemy(0.1, 54, 4, 2),
      group(0.1, [paths[92], paths[90], paths[91], paths[54], paths[72]]),
    ],
    big: [
      none(0.8), enemy(0.2, 134, 2), enemy(0.2, 135), enemy(0.04, 31),
      group(0.1, [paths[53], paths[55], paths[35]]),
      group(0.2, [member(90, 1, 3), member(91, 1, 3), member(72, 0, 1), paths[92], paths[136], paths[35]], 2),
      enemy(0.1, 137), enemy(0.05, 138), enemy(0.1, 89), enemy(0.2, 93), enemy(0.1, 70), enemy(0.07, 32),
      enemy(0.01, 27), enemy(0.03, 5), enemy(0.03, 22), group(0.05, [paths[94], paths[55]]),
      group(0.05, [paths[93], paths[16]]),
    ],
    turret: [
      none(0.5), enemy(0.1, 95), enemy(0.1, 96),
    ],
  };
  const clouds: EnemyPools = {
    small: [
      none(0.5), enemy(0.1, 73), enemy(0.3, 38, 4), enemy(0.3, 146), enemy(0.5, 17, 2), enemy(0.05, 31),
      enemy(0.5, 13), enemy(0.4, 9), enemy(0.5, 196), enemy(0.07, 70), enemy(0.07, 10), enemy(0.07, 22),
      ngPlus(0.1, 33, 1), ngPlus(0.1, 5, 2), ngPlus(0.05, 75, 1), ngPlus(0.05, 45, 2),
    ],
  };
  const lake_deep: EnemyPools = {
    small: [
      none(1.5), enemy(0.3, 147, 5), enemy(0.2, 115, 3), enemy(0.1, 197),
    ],
  };
  const the_end: EnemyPools = {
    small: [
      none(0.4), enemy(0.2, 198), enemy(0.2, 199), enemy(0.2, 200), enemy(0.01, 201), enemy(0.004, 73),
      enemy(0.001, 38), enemy(0.1, 43, 2),
    ],
    unique: [
      none(0.1), offset(1, 224, 2),
    ],
    large: [
      none(0.1), offset(1, 225, 1),
    ],
  };
  const the_sky: EnemyPools = {
    small: [
      none(0.4), enemy(0.1, 202), enemy(0.2, 203), enemy(0.2, 204), enemy(0.01, 205), enemy(0.004, 146),
      enemy(0.001, 38), enemy(0.1, 43, 2), enemy(0.1, 13, 2), enemy(0.04, 31),
    ],
    big: [
      none(1.8), enemy(0.03, 73), enemy(0.03, 38),
    ],
    unique: [
      none(0.1), offset(1, 224, 2),
    ],
    large: [
      none(0.1), offset(1, 225, 1),
    ],
  };
  const winter_caves: EnemyPools = {
    small: [
      none(0.5), enemy(0.1, 80), enemy(0.2, 2), enemy(0.2, 1), enemy(0.1, 43), enemy(0.05, 17),
      enemy(0.1, 75),
    ],
    big: [
      none(0.5), enemy(0.2, 64), enemy(0.15, 82), enemy(0.15, 83), enemy(0.2, 11), enemy(0.05, 31),
      enemy(0.3, 238), enemy(0.05, 222), enemy(0.2, 75), enemy(0.2, 227), ngPlus(0.01, 45, 2),
    ],
    unique: [
      none(0), enemy(0.5, 21, 3), enemy(0.3, 23, 2), enemy(0.1, 42),
    ],
  };
  const biome_watchtower: EnemyPools = {
    small: [
      none(0.2), group(0.1, [paths[1], paths[2]], 2), group(0.1, [member(1, 1, 2), member(2, 0, 2)], 2),
      enemy(0.1, 30), enemy(0.1, 29, 2), enemy(0.1, 7, 2), enemy(0.05, 11, 2), enemy(0.01, 15, 2),
      enemy(0.002, 8, 2), enemy(0.04, 18), ngPlus(0.1, 8, 1), ngPlus(0.1, 6, 2),
      group(0.1, [member(1, 0, 1), member(2, 1, 2), member(25, 0, 1)]), ngPlus(0.1, 66, 1),
      ngPlus(0.1, 46, 2),
      { prob: 1.1, min_count: 1, max_count: 2, entities: [paths[3], paths[4]], spawn_check: 'jussi' },
      { prob: 1.1, min_count: 1, max_count: 2, entities: [member(3, 1, 2), member(4, 0, 2)], spawn_check: 'jussi' },
      season(1.1, 67, 'jussi'), season(1.1, 47, 'jussi', 2), season(1.1, 39, 'jussi', 2),
      season(1.05, 221, 'jussi', 2), season(1.01, 221, 'jussi', 2), season(1.002, 221, 'jussi', 2),
      season(1.04, 26, 'jussi'), season(1.05, 221, 'jussi'), season(1.1, 221, 'jussi'),
      { prob: 1.1, min_count: 1, max_count: 1, entities: [member(3, 0, 1), member(4, 1, 2)], spawn_check: 'jussi' },
    ],
    big: [
      none(0.3), group(0.1, [paths[6], member(1, 1, 3), member(2, 1, 3)]),
      { prob: 0.1, min_count: 1, max_count: 1, ngpluslevel: 1, entities: [paths[6], member(1, 1, 2), member(2, 1, 2), member(25, 1, 2)] },
      enemy(0.1, 11), enemy(0.03, 15), enemy(0.04, 18), enemy(0.005, 8),
      group(0.02, [paths[24], member(1, 1, 3), member(2, 1, 3), member(18, 1, 1)]),
      group(0.04, [paths[25], member(1, 1, 2), member(2, 1, 2)]), ngPlus(0.05, 222, 1), ngPlus(0.075, 32, 2),
      ngPlus(0.04, 27, 3),
      { prob: 2.1, min_count: 1, max_count: 1, entities: [paths[48], member(3, 1, 3), member(4, 1, 3)], spawn_check: 'jussi' },
      { prob: 2.1, min_count: 1, max_count: 1, ngpluslevel: 1, entities: [paths[48], member(3, 1, 2), member(4, 1, 2)], spawn_check: 'jussi' },
      season(2.04, 26, 'jussi'),
      { prob: 2.02, min_count: 1, max_count: 1, entities: [paths[116], member(3, 1, 3), member(4, 1, 3), member(26, 1, 1)], spawn_check: 'jussi' },
    ],
  };
  const fungiforest: EnemyPools = {
    small: [
      none(2.2), enemy(0.5, 19, 3), enemy(0.5, 20, 2), enemy(0.1, 109, 2), enemy(0.2, 63, 4, 2),
      enemy(0.1, 61, 4, 2), enemy(0.08, 99),
    ],
    big: [
      none(2.7), enemy(0.4, 19, 3), enemy(0.2, 99), enemy(0.1, 63, 5, 3), enemy(0.2, 41), enemy(0.4, 20, 2),
      group(0.2, [member(19, 1, 3), member(20, 1, 1)]),
      group(0.08, [member(19, 1, 3), member(20, 1, 1), member(99, 1, 1)]), ngPlus(0.1, 16, 2),
      enemy(0.1, 79), ngPlus(0.1, 148, 1),
    ],
  };
  const sandcave: EnemyPools = {
    small: [
      none(0.4), group(0.1, [paths[1], paths[2]], 2),
      group(0.1, [member(1, 1, 2), member(2, 1, 2), member(18, 0, 1)], 2), enemy(0.05, 15, 2),
      enemy(0.2, 24), enemy(0.1, 107), enemy(0.2, 74), enemy(0.09, 6), enemy(0.05, 35), ngPlus(0.1, 66, 1),
      ngPlus(0.1, 46, 2),
    ],
    big: [
      none(0.3), group(0.1, [paths[6], member(1, 1, 3), member(2, 1, 3), member(18, 0, 1)]), enemy(0.1, 11),
      enemy(0.03, 15), enemy(0.01, 8), enemy(0.05, 206), enemy(0.07, 13, 2), enemy(0.07, 12, 2),
      enemy(0.07, 9, 2), group(0.02, [paths[24], member(1, 1, 2), member(2, 1, 2), member(18, 0, 1)]),
    ],
    unique: [
      none(0), enemy(1, 11), enemy(0.1, 15), enemy(0.02, 8), group(0.1, [paths[11], paths[117]]),
    ],
    unique2: [
      none(0), enemy(0.6, 1, 2), enemy(0.6, 2, 2), enemy(0.5, 30),
    ],
  };
  const liquidcave: EnemyPools = {
    small: [
      none(0.2), enemy(0.1, 44), enemy(0.1, 84), enemy(0.1, 37), enemy(0.1, 10),
      { prob: 0.1, min_count: 1, max_count: 1, entities: [paths[13], paths[12]], ngpluslevel: 1 },
      { prob: 0.1, min_count: 1, max_count: 1, entities: [paths[5], paths[9]], ngpluslevel: 1 },
    ],
    big: [
      none(0.2), enemy(0.1, 44), enemy(0.1, 84, 2), enemy(0.08, 60), enemy(0.1, 144), enemy(0.1, 10),
      { prob: 0.1, min_count: 1, max_count: 1, entities: [paths[14], paths[36]], ngpluslevel: 2 },
      ngPlus(0.05, 222, 1), ngPlus(0.05, 27, 2),
    ],
    statues: [
      enemy(0.4, 0), enemy(0.2, 239), enemy(0.2, 240), enemy(0.2, 241), enemy(0.2, 242), enemy(0.2, 243),
      enemy(0.2, 244), enemy(0.2, 245), enemy(0.2, 246), enemy(0.2, 247), enemy(0.2, 248), enemy(0.2, 249),
      enemy(0.2, 250), enemy(0.1, 251), enemy(0.1, 252),
    ],
  };
  const robobase: EnemyPools = {
    small: [
      none(0.8), enemy(0.2, 207), enemy(0.2, 149), enemy(0.08, 150), enemy(0.12, 151), enemy(0.12, 152),
      enemy(0.2, 54, 2), enemy(0.1, 208),
    ],
    big: [
      none(0.8), enemy(0.1, 209), enemy(0.1, 150), enemy(0.1, 151), enemy(0.1, 149), enemy(0.1, 152),
      enemy(0.2, 210), enemy(0.1, 32), enemy(0.08, 27),
    ],
    turret: [
      none(0.5), enemy(0.1, 95), enemy(0.1, 96),
    ],
  };
  const wizardcave: EnemyPools = {
    small: [
      none(0.4), enemy(0.2, 108, 3, 2), enemy(0.2, 17, 3, 2), enemy(0.05, 64), enemy(0.1, 13),
      enemy(0.1, 36), enemy(0.1, 12), enemy(0.1, 9), enemy(0.1, 10), enemy(0.1, 37, 3, 2), enemy(0.1, 5),
      enemy(0.1, 14), enemy(0.1, 22), enemy(0.1, 33), enemy(0.1, 211), enemy(0.1, 44),
    ],
    big: [
      none(0.4), enemy(0.2, 17, 3, 2), group(0.1, [paths[13], paths[12]]),
      group(0.1, [paths[12], paths[36]]), group(0.1, [paths[36], paths[9]]),
      group(0.1, [paths[9], paths[5]]), group(0.1, [paths[5], paths[14]]),
      group(0.1, [paths[14], paths[10]]), group(0.1, [paths[10], paths[37]]),
      group(0.1, [paths[37], paths[22]]), group(0.1, [paths[22], paths[33]]),
      group(0.1, [paths[33], paths[13]]),
      group(0.02, [paths[13], paths[12], paths[36], paths[9], paths[10], paths[14], paths[37], paths[5], paths[22], paths[33]]),
    ],
    scorpions: [
      enemy(0.7, 0), enemy(0.3, 56),
    ],
    unique: [
      none(0.5), offset(1.5, 224, 2), offset(0.5, 230, 2), offset(0.2, 231, 2), offset(0.2, 232, 2),
    ],
    large: [
      none(0.5), offset(1.5, 225, 1), offset(0.5, 233, 1), offset(0.2, 234, 1), offset(0.2, 235, 1),
    ],
    ghost_crystal: [
      none(0.5), group(1, [member(145, 1, 3), paths[227]]),
    ],
    scavengers: [
      none(0.5), group(0.2, [paths[2], paths[1]], 3), enemy(0.1, 6), enemy(0.1, 24), enemy(0.05, 74),
    ],
  };
  const meat: EnemyPools = {
    small: [
      none(0.1), enemy(0.3, 66, 2), enemy(0.3, 212, 2), enemy(0.5, 62, 4), enemy(0.2, 46), enemy(0.1, 153),
    ],
    big: [
      none(0.3), enemy(0.05, 112), enemy(0.01, 59), enemy(0.1, 153, 3, 2), enemy(0.2, 5), enemy(0.1, 78),
      enemy(0.05, 222), season(0.01, 114, 'august24', 2), enemy(0.2, 213), enemy(0.1, 32),
      { prob: 0.06, min_count: 1, max_count: 1, ngpluslevel: 1, entity: paths[27] }, enemy(0.1, 44),
    ],
    unique: [
      none(0), enemy(0.1, 13), enemy(0.1, 12), enemy(0.07, 9), enemy(0.1, 81),
    ],
    unique2: [
      none(0), enemy(0.5, 46, 4, 3),
    ],
    mouth: [
      enemy(0.4, 253), enemy(0.3, 254), enemy(1.5, 0),
    ],
  };
  const lake_statue: EnemyPools = {
    fish: [
      enemy(1, 147), enemy(1, 0),
    ],
    small: [
      enemy(1, 0), enemy(1, 214, 3), enemy(1, 215, 3), enemy(1, 216), enemy(1, 217, 5, 2), enemy(0.05, 218),
    ],
    hiisi: [
      enemy(0.3, 219, 2, 2), enemy(0.1, 220, 2, 2), enemy(0.1, 39),
      group(0.1, [paths[47], paths[47], paths[39]]), enemy(0.12, 39), group(0.1, [paths[3], paths[4]], 2),
      group(0.1, [member(3, 1, 2), member(4, 0, 2)], 2), enemy(0.1, 67), enemy(0.1, 47, 2),
      enemy(0.1, 39, 2), enemy(0.04, 26), enemy(0.1, 65), ngPlus(0.1, 48, 2),
      group(0.1, [member(3, 0, 1), member(4, 1, 2)]),
    ],
  };
  const pyramid: EnemyPools = {
    small: [
      none(2.5), enemy(0.3, 154), enemy(0.2, 155), enemy(0.1, 23), enemy(0.3, 56), enemy(0.2, 41),
      enemy(0.005, 31), enemy(0.1, 10), enemy(0.1, 43, 2), enemy(0.1, 14, 2), enemy(0.05, 5, 2),
      enemy(0.05, 22, 2), enemy(0.05, 75, 2), ngPlus(0.05, 222, 1), enemy(0.05, 79), enemy(0.05, 148),
      enemy(0.01, 45),
    ],
    big: [
      none(2.5), enemy(0.1, 23), enemy(0.07, 82), enemy(0.2, 155), enemy(0.3, 154), enemy(0.07, 83),
      enemy(0.3, 56),
    ],
    scorpions: [
      enemy(0.2, 0), enemy(0.3, 56),
    ],
    unique: [
      none(0.1), offset(1, 224, 2),
    ],
    large: [
      none(0.1), offset(1, 225, 1),
    ],
    scavengers: [
      none(0.9), group(0.2, [paths[2], paths[1]], 3), enemy(0.1, 6), enemy(0.1, 24), enemy(0.05, 74),
    ],
  };
  const BIOME_ENEMY_MAP: Record<string, EnemyPools> = {
    coalmine, coalmine_alt, excavationsite, fungicave, snowcave, wandcave, snowcastle, rainforest,
    rainforest_open: rainforest, rainforest_dark, vault, crypt, vault_frozen, clouds, lake_deep, the_end,
    the_sky, winter_caves, biome_watchtower, fungiforest, sandcave, liquidcave, robobase, wizardcave, meat,
    lake_statue, pyramid,
  };
  const TOWER_ENEMIES = [
    'acidshooter', 'alchemist', 'ant', 'assassin', 'barfer', 'bat', 'bigbat', 'bigfirebug', 'bigzombie',
    'blob', 'bloodcrystal_physics', 'bloom', 'chest_mimic', 'coward', 'crystal_physics', 'drone_physics',
    'drone_shield', 'enlightened_alchemist', 'failed_alchemist', 'failed_alchemist_b', 'firebug', 'firemage',
    'fireskull', 'flamer', 'fly', 'frog', 'frog_big', 'fungus', 'fungus_big', 'fungus_giga', 'gazer',
    'ghoul', 'giant', 'giantshooter', 'healerdrone_physics', 'icemage', 'icer', 'iceskull', 'lasershooter',
    'longleg', 'maggot', 'miner', 'miner_fire', 'missilecrab', 'monk', 'necromancer', 'necromancer_shop',
    'phantom_a', 'phantom_b', 'rat', 'roboguard', 'scavenger_clusterbomb', 'scavenger_heal',
    'scavenger_grenade', 'scavenger_leader', 'scavenger_mine', 'scavenger_poison', 'scavenger_smg',
    'shooterflower', 'shotgunner', 'skullfly', 'skullrat', 'slimeshooter', 'sniper', 'spitmonster',
    'statue_physics', 'tank', 'tank_rocket', 'tank_super', 'tentacler', 'tentacler_small', 'thundermage',
    'thundermage_big', 'thunderskull', 'turret_left', 'turret_right', 'wizard_dark', 'wizard_hearty',
    'wizard_neutral', 'wizard_poly', 'wizard_returner', 'wizard_swapper', 'wizard_tele', 'wizard_twitchy',
    'wizard_weaken', 'wizard_homing', 'wolf', 'wraith', 'wraith_glowing', 'wraith_storm', 'zombie',
    'skycrystal_physics', 'scavenger_shield', 'spearbot', 'statue', 'goblin_bomb', 'snowcrystal',
    'hpcrystal',
  ];
  return { BIOME_ENEMY_MAP, TOWER_ENEMIES };
}
