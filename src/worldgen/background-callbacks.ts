/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import type { POI } from '../telescope/telescope-adapter';
import { NollaPrng } from './nolla';
import { skyTemples } from './spawn-callbacks';

const base = 'data/biome_impl/', vault = base + 'vault/', mines = base + 'excavationsite/';
const temple = base + 'static_tile/temples-assets/';
const warning = vault + 'warningstrip_background.png', bottom = mines + 'tower_bottom_1.png';
const beams = ['beam_low', 'beam_low_flipped', 'beam_steep', 'beam_steep_flipped'];
const hints = ['boss_hint_bg', 'boss_phase2_bg', 'watchtower_hint_bg', 'darkness_hint_bg', 'darkness_hint_bg_2',
  'potion_mimics_hint_bg', 'barren_hint_bg'].map(name => temple + name + '.png');

function series(prefix: string, weights: number[], suffix = '.png') {
  return weights.map((weight, index) => ({ file: prefix + (index + 1) + suffix, weight }));
}
type Entry = { file: string; weight: number };
function table(entries: Entry[], z = 40) {
  let total = 0;
  for (const entry of entries) total += entry.weight;
  return { entries, total, z };
}

const crypt = table([{ file: '', weight: 3 },
  ...series(base + 'crypt/pillars_0', [1, 1, 1], '_background.png'),
  ...series(base + 'crypt/alcove_0', [1, 2, 2, 1, 1, 1], '_background.png')]);
const slabs = table([{ file: '', weight: 4 },
  ...series(base + 'crypt/slab_0', [1, 0.5, 0.5, 1, 1, 1, 1], '_background.png')]);
const drapes = table([{ file: '', weight: 4 }, ...series(base + 'wizardcave/drape_', [1, 0.66, 0.33])]);
const gears = table(['', '2', '3'].map(i => ({ weight: 1, file: mines + 'mechanism_background' + i + '.png' })), 50);
const mids = table(series(mines + 'tower_mid_', [1, 1, 0.5, 0.5]));
const tops = table(series(mines + 'tower_top_', [1, 1, 1, 2, 1]), 20);
const pillars = table(series(vault + 'pillar_0', [1, 0.2, 0.2, 0.3, 0.2], '_background.png'));
const bases = table(series(vault + 'pillar_base_0', [1, 1], '_background.png'));

export const BG_SPRITE_FILES = [
  ...[crypt, slabs, drapes, gears, mids, tops, pillars, bases].flatMap(t => t.entries.map(e => e.file).filter(Boolean)),
  warning, bottom, ...beams.map(name => mines + name + '.png'), ...hints,
];

export const backgroundFunctions = new Set(['load_warning_strip', 'load_pillar', 'load_pillar_base',
  'load_background_scene', 'load_small_background_scene', 'load_pixel_scene2', 'spawn_tower_short', 'spawn_tower_tall',
  ...beams.map(name => 'spawn_' + name), 'spawn_puzzle_watchtower', 'spawn_boss', 'spawn_boss_phase2_marker',
  'spawn_puzzle_darkness', 'spawn_puzzle_potion_mimics', 'spawn_puzzle_barren']);

type Sprite = { file: string; x: number; y: number; z: number; corners: boolean };

/** A successful background callback consumes the site, even for an empty
 * roll and even when the underlying object callback is marked inactive. */
export function backgroundSprite(biome: string, fn: string, seed: number, x: number, y: number): POI | null {
  const sprites: Sprite[] = [], random = new NollaPrng(0);
  function add(file: string, x: number, y: number, z = 0, corners = false) {
    sprites.push({ file, x, y, z, corners });
  }
  function pick(pool: ReturnType<typeof table>, x: number, y: number) {
    let weight = random.ProceduralRandom(seed, x, y) * pool.total;
    for (const entry of pool.entries) {
      if (weight <= entry.weight) {
        if (entry.file) add(entry.file, x, y, pool.z, true);
        return;
      }
      weight -= entry.weight;
    }
  }

  if ((biome === 'vault' || biome === 'robobase') && fn === 'load_warning_strip') add(warning, x, y - 4, 40);
  else if (biome === 'vault' && fn === 'load_pillar') pick(pillars, x, y + 3);
  else if (biome === 'vault' && fn === 'load_pillar_base') pick(bases, x, y + 3);
  else if (biome === 'crypt' && fn === 'load_background_scene') pick(crypt, x + 5, y);
  else if (biome === 'crypt' && fn === 'load_small_background_scene') pick(slabs, x, y);
  else if (biome === 'wizardcave' && fn === 'load_small_background_scene') pick(drapes, x, y);
  else if (biome === 'excavationsite') {
    if (fn === 'load_pixel_scene2') pick(gears, x, y);
    else if (fn === 'spawn_tower_short' || fn === 'spawn_tower_tall') {
      if (random.ProceduralRandom(seed, x, y) <= 0.5) {
        const height = fn === 'spawn_tower_short' ? random.ProceduralRandomi(seed, x - 4, y + 3, 0, 2) :
          random.ProceduralRandomi(seed, x + 7, y - 1, 2, 3);
        add(bottom, x, y + 15, 40, true);
        let top = y + 15 - 60;
        for (let i = 0; i < height && top > 1600; i++, top -= 60) pick(mids, x, top);
        pick(tops, x - 50, top);
      }
    } else {
      const beam = beams.indexOf(fn.slice(6));
      if (beam < 0) return null;
      add(mines + beams[beam] + '.png', x - (beam < 2 ? 60 : 35), y - (beam < 2 ? 35 : 60), 60, true);
    }
  } else if (skyTemples.has(biome)) {
    if (fn === 'spawn_puzzle_watchtower') add(hints[2], x, y);
    else if (!(x > -16000 && x < 16000)) return null;
    else if (fn === 'spawn_boss') add(hints[0], x - 16, y - 40);
    else if (fn === 'spawn_boss_phase2_marker') add(hints[1], x + 2, y - 10);
    else if (fn === 'spawn_puzzle_darkness') { add(hints[3], x - 120, y - 4); add(hints[4], x - 18, y + 40); }
    else if (fn === 'spawn_puzzle_potion_mimics') add(hints[5], x - 22, y - 22);
    else if (fn === 'spawn_puzzle_barren') add(hints[6], x - 15, y - 30);
    else return null;
  } else return null;
  return { type: 'bg_sprites', sprites, x, y };
}
