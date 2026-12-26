/**
 * Scene placement data adapted from noita-telescope (copyright 2026 Lymm,
 * MIT). See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
export type Stamp = (biome: string, scene: string, x: number, y: number) => void;
export interface SceneOptions {
  enableStaticPixelScenes: string;
  sunState?: boolean;
  darksunState?: boolean;
  date?: { month: number; day: number };
}

const required = 1, plus = 2, nightmare = 4, fullRequired = 8, classicOnly = 16;
type Placement = [folder: string, name: string, x: number, y: number, flags?: number];
const regular: Placement[] = [
  ['pyramid', 'boss_limbs', 9726, -1024, required],
  ['snowcastle', 'altar_snowcastle_capsule', 143, 5112, required],
  ['snowcastle', 'forge', 1464, 5976],
  ['vault', 'altar_vault_capsule', 143, 8704, required],
  ['snowcave', 'altar_snowcave_capsule', 127, 3072, required],
  ['general', 'tower_start', 9676, 9086, required],
  ['general', 'the_end_shop', 0, 24576, required],
  ['general', 'the_end_shop', 0, -13954, required],
  ['general', 'greed_treasure', 9216, 4096],
  ['general', 'fishing_hut', -12600, 140],
  ['overworld', 'essence_altar', -6948, -270, plus],
  ['overworld', 'essence_altar_desert', 12519, -30, plus],
  ['overworld', 'essence_altar', -43300, -270],
  ['overworld', 'essence_altar_desert', -23833, -30],
  ['overworld', 'essence_altar', 29404, -270],
  ['overworld', 'essence_altar_desert', 48871, -30],
  ['general', 'bunker', -12603, 326],
  ['general', 'bunker2', -12953, 540],
  ['overworld', 'snowy_ruins_eye_pillar', -2446, -223],
  ['general', 'rainbow_cloud', -14059, -2851],
  ['overworld', 'cliff', -12400, -400],
  ['general', 'eyespot', -3408, 1712, required],
  ['general', 'eyespot', 5852, -4944],
  ['general', 'eyespot', 15024, 1712, required],
  ['general', 'eyespot', -1360, 9904, required],
  ['general', 'eyespot', 12976, 9904, required],
  ['overworld', 'desert_ruins_base_01', 5890, 0],
  ['overworld', 'music_machine_stand', 14650, -34],
  ['overworld', 'music_machine_stand', -1953, -1360],
  ['general', 'huussi', 9000, -1900],
  ['general', 'lavalake_pit', 3584, 2560, classicOnly],
  ['general', 'lavalake_pit_cracked', 3584, 2048, classicOnly],
  ['general', 'cauldron', 3584, 5120, fullRequired],
];
const difficult: Placement[] = [
  regular[0],
  ['general', 'clean_entrance', 128, 1535, required],
  ['general', 'clean_entrance', 128, 4095, required],
  ['general', 'clean_entrance', 128, 6655, required],
  ['general', 'clean_entrance', 128, 10751, required],
  regular[1], regular[3], regular[4],
];
const spliced: [name: string, x: number, y: number, flags: number][] = [
  ['boss_arena', 1536, 12288, fullRequired | plus | nightmare],
  ['gourd_room', -16896, -7168, fullRequired | plus],
  ['lake_statue', -14848, 0, plus | nightmare],
  ['lavalake_pit_bottom', 2560, 3072, 0],
  ['lavalake2', 2048, 0, fullRequired],
  ['moon', 0, -26112, required | plus | nightmare],
  ['moon_dark', 0, 37512, required | plus],
  ['mountain_lake', 2560, 0, nightmare],
  ['skull', 14848, 16128, 0],
  ['skull_in_desert', 7100, -100, plus | nightmare],
  ['tree', -2048, -1324, plus | nightmare],
  ['watercave', -2048, 0, required],
];

// A stamp table has exactly one key per ARGB biome. Preserve both the
// alpha byte and the order of overlapping pieces within a mountain cell.
type Part = [name: string, dx?: number, dy?: number];
type Cell = [biome: string, ...parts: Part[]];
const cells = new Map<number, Cell>([
  [0xff24888a, ['excavationsite_cube_chamber', ['cube_chamber']]],
  [0xff18a0d6, ['snowcave_secret_chamber', ['secret_chamber']]],
  [0xff18d6d6, ['snowcastle_hourglass_chamber', ['hourglass_chamber']]],
  [0xff364d24, ['dragoncave', ['dragoncave']]],
  [0xff9e4302, ['robot_egg', ['robot_egg']]],
  [0xffbaa345, ['secret_lab', ['secret_lab']]],
  [0xff804169, ['wizardcave_entrance', ['wizardcave_entrance']]],
  [0xff5f8fab, ['teleroom', ['teleportroom']]],
  [0xff157cb7, ['mystery_teleport', ['mystery_teleport']]],
  [0xff57cace, ['ocarina', ['ocarina']]],
  [0xff157cb0, ['essenceroom', ['essenceroom']]],
  [0xff157cb5, ['essenceroom_hell', ['essenceroom']]],
  [0xff157cb6, ['essenceroom_alc', ['essenceroom_submerged']]],
  [0xff157cb8, ['essenceroom_air', ['essenceroom']]],
  [0xff1f3b62, ['mestari_secret', ['secret_lab']]],
  [0xff1f3b64, ['ghost_secret', ['secret_lab']]],
  [0xff57dace, ['alchemist_secret', ['alchemist_secret']]],
  [0xff0a95a4, ['funroom', ['funroom']]],
  [0xff567cb0, ['moon_room', ['essenceroom']]],
  [0xff326655, ['rock_room', ['essenceroom']]],
  [0xffe17e32, ['null_room', ['null_room']]],
  [0xff39a760, ['gun_room', ['essenceroom']]],
  [0xff9d893d, ['roboroom', ['roboroom']]],
  [0xff796620, ['meatroom', ['meatroom']]],
  [0xffeba500, ['scale', ['scale', 100, 382]]],
  [0xff9d99d1, ['song_room', ['alchemist_secret_music']]],
  [0xff968f5f, ['pyramid_left', ['left']]],
  [0xff968f96, ['pyramid_right', ['right']]],
  [0xffc88f5f, ['pyramid_top', ['top']]],
  [0xff967f5f, ['pyramid_entrance', ['entrance']]],
  [0xff167f5f, ['pyramid_hallway', ['hallway']]],
  [0xfff0d517, ['roadblock', ['roadblock']]],
  [0xff93cb5a, ['temple_altar_right_snowcastle', ['altar_right_snowcastle', 0, 256]]],
  [0xff93cb4f, ['temple_altar_right_snowcave', ['altar_right_snowcastle', 0, 256]]],
  [0xff93cb4e, ['temple_altar_right', ['altar_right', 0, 256]]],
  [0xff93cb4d, ['temple_altar_left', ['altar_left', 0, 256]]],
  [0xff93cb4c, ['temple_altar', ['altar', 0, 256]]],
  [0xffc08082, ['mountain_floating_island', ['floating_island']]],
  [0xffc08080, ['mountain_top', ['top']]],
  [0xffe08080, ['mountain_right_stub', ['right_stub']]],
  [0xff408080, ['mountain_right', ['right']]],
  [0xff204060, ['mountain_hall', ['hall']]],
  [0xff208080, ['mountain_left_entrance', ['left_entrance']]],
  [0xff50eed7, ['boss_victoryroom', ['boss_victoryroom']]],
  [0xff0da899, ['boss_arena_top', ['boss_arena_top']]],
  [0xff3d3e41, ['solid_wall_tower_10', ['essenceroom']]],
  [0xff4118d6, ['lavalake_racing', ['lavalake_racing']]],
]);
for (let i = 0; i < 12; i++) {
  const suffix = String(i).padStart(2, '0');
  cells.set(0xffffd100 + parseInt(suffix, 16), ['orbroom_' + suffix, ['orbroom']]);
}
const fullCells = new Map(cells);
fullCells.set(0xffe08080, ['mountain_right_stub', ['right_stub', -38]]);
fullCells.set(0xff408080, ['mountain_right', ['right_bottom', 320, 512], ['right']]);
fullCells.set(0xff204060, ['mountain_hall', ['hall'], ['hall_instructions'], ['hall_b', 0, 512],
  ['hall_br', 512, 512], ['hall_r', 512], ['hall_bottom', -512, 512], ['hall_bottom_2', 552, 512]]);
fullCells.set(0xff208080, ['mountain_left_entrance',
  ['left_entrance_bottom', 0, 512], ['left_stub_edge', 0, 512], ['left_entrance']]);
fullCells.set(0xff608080, ['mountain_left_stub', ['left_stub'], ['left_entrance_below', 512]]);
fullCells.set(0xff3d5a4f, ['lavalake_pit', ['lavalake_pit']]);

export function stampFixedScenes(stamp: Stamp, pixels: Uint32Array, width: number, ng: number, hard: boolean,
  pw: number, plane: number, option: string, sceneOnly?: ReadonlySet<number>) {
  if (option === 'off') return;
  const needed = sceneOnly ? required | fullRequired : required;
  for (const [biome, name, x, y, flags = 0] of hard ? difficult : regular) {
    if ((ng > 0 && !(flags & plus)) || (option === 'some' && !(flags & needed)) || (sceneOnly && flags & classicOnly)) continue;
    if (Math.floor((x + width * 256) / (width * 512)) === pw && Math.floor((y + 7168) / 24576) === plane)
      stamp(biome, name, x, y);
  }

  if (plane !== 0 || (!sceneOnly && option !== 'all')) return;
  const table = sceneOnly ? fullCells : cells;
  const base = (pw * width - width / 2) * 512;
  for (let col = 0; col < width; col++) {
    for (let row = 0; row < 48; row++) {
      const color = pixels[row * width + col];
      const entry = table.get(color);
      if (!entry || (option !== 'all' && !sceneOnly?.has(color & 0xffffff))) continue;
      const x = base + col * 512, y = (row - 14) * 512;
      for (let i = 1; i < entry.length; i++) {
        const [name, dx = 0, dy = 0] = entry[i] as Part;
        stamp(entry[0], color === 0xff3d5a4f && y > 2000 && y < 2400 ? 'lavalake_pit_cracked' : name, x + dx, y + dy);
      }
    }
  }
}

// Spliced layers use absolute coordinates on every pass, including the
// vertical passes. Their ordering relative to the seeded rooms is visible.
export function stampSplicedScenes(stamp: Stamp, settings: SceneOptions, full: boolean, ng: number, hard: boolean) {
  const option = settings.enableStaticPixelScenes;
  if (option === 'off') return;
  const needed = full ? required | fullRequired : required;
  for (const [name, x, y, flags] of spliced) {
    if ((ng > 0 && !(flags & plus)) || (hard && !(flags & nightmare)) || (option === 'some' && !(flags & needed))) continue;
    if ((name === 'moon' && settings.sunState) || (name === 'moon_dark' && settings.darksunState)) continue;
    stamp('spliced', name, x, y);
  }
}
