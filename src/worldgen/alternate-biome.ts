/**
 * TypeScript fallback for native/worldgen/src/biome.rs. The gameplay rules
 * derive from Lymm's noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import type { BiomeLayout, ORB_NAMES } from './biome-layout';
import { NollaPrng } from './nolla';

const width = 64;
const regular = [
  0xffd56517, 0xffd56517, 0xffe861f0, 0xff124445, 0xff1775d5, 0xff0046ff,
  0xffa08400, 0xff808000, 0xff008000, 0xffe1cd32, 0xff0080a8, 0xff006c42, 0xff786c42,
];
const tower = [
  0xff3d3e37, 0xff3d3e37, 0xff3d3e3b, 0xff3d3e38, 0xff3d3e39,
  0xff3d3e3a, 0xff3d3e3c, 0xff3d3e3c, 0xff3d3e3d, 0xff3d3e3e,
];
const orbColors = [
  0xffc88f5f, 0xffc08082, 0xffffd102, 0xffffd104, 0xffffd108, 0xffffd109,
  0xffffd110, 0xffffd103, 0xffffd105, 0xffffd106, 0xffffd107,
];
const nightmareOrbs = [[51, 11], [33, 11], [12, 19], [51, 19], [31, 45], [14, 42], [52, 45]];
// The first two orbs stay fixed on NG+. Each subsequent row encodes the
// starting chunk and the inclusive draw spans for X and Y.
const randomOrbs = [
  [10, 18, 5, 2], [49, 17, 5, 3], [27, 44, 9, 2], [12, 40, 6, 3], [51, 41, 4, 5],
  [58, 34, 5, 5], [40, 21, 9, 11], [17, 21, 7, 8], [1, 24, 7, 9],
];

function chooseColors(rng: NollaPrng, level: number, nightmare: boolean) {
  const colors = regular.slice();
  const swap = (a: number, b: number) => {
    const hold = colors[a];
    colors[a] = colors[b];
    colors[b] = hold;
  };
  if (level && level % 3 === 0) {
    // The shuffle supersedes Tower. The tenth entry supplies the crypt.
    for (let i = colors.length - 1; i > 0; --i) swap(i, rng.Random(0, i));
    colors[12] = colors[9];
    colors[9] = regular[9];
    colors[11] = regular[11];
  } else if (level && level % 2 === 0) {
    for (let i = 0; i < 9; i++) colors[i] = tower[i];
    colors[12] = tower[9];
  }
  if (nightmare) {
    colors[0] = 0xffd57917;
    swap(0, 3);
  } else if (rng.Random(0, 100) < 35) swap(0, 1);
  for (const [a, b] of [[2, 3], [4, 5], [6, 7], [9, 2], [11, 9]]) {
    if (rng.Random(0, 100) < 35) swap(a, b);
  }
  return colors;
}

/** Paint into the caller's 64 × 48 copy and return orbs in placement order. */
export function paintAlternateBiome(
  seed: number, level: number, gameMode: string,
  pixels: Uint32Array, fullPixels: boolean, orbNames: typeof ORB_NAMES,
): BiomeLayout['orbs'] {
  const nightmare = gameMode === 'nightmare' && level === 0;
  const clampFirst = nightmare || (fullPixels && gameMode === 'nightmare');
  const rng = new NollaPrng(0);
  rng.SetRandomSeed((seed + level) >>> 0, 4573, 4621);
  const [coal, collapsed, fungal, excavation, snow, hiisi, upper, lower, vault, sand, , wand, crypt] =
    chooseColors(rng, level, nightmare);
  if (level && level % 7 === 0) {
    const old = pixels[5 * width + 16];
    const replacement = [0xffcc9944, 0xffd6d8e3, 0xff33e311][(level / 7) % 3];
    for (let i = 0; i < pixels.length; i++) if (pixels[i] === old) pixels[i] = replacement;
  }

  function tunnel(x: number, y: number, direction: number, color: number, jitter: number) {
    if (rng.Random(0, 100) >= 65) return;
    if (jitter) y += rng.Random(0, jitter);
    const length = rng.Random(jitter ? 5 : 4, 50);
    for (let step = 1; step <= length; step++) {
      pixels[y * width + x] = color;
      const dx = step < 5 || rng.Random(0, 100) < 75 ? direction : -direction;
      x = Math.min(62, Math.max(2, x + dx));
      pixels[y * width + x] = color;
      // Nightmare clamps before each vertical step. Only the full-pixel
      // rules keep this ordering on a positive NG+ level.
      if (clampFirst) y = Math.min(45, Math.max(17, y));
      if (step > 3) y += rng.Random(0, 100) < 65 ? 1 : -1;
      if (!clampFirst) y = Math.min(45, Math.max(17, y));
      if (step > 6) {
        const p = y * width + x;
        if (rng.Random(0, 100) < 35) pixels[p - 1] = color;
        if (rng.Random(0, 100) < 35) pixels[p + 1] = color;
        if (rng.Random(0, 100) < 35) pixels[p - width] = color;
        if (rng.Random(0, 100) < 35) pixels[p + width] = color;
      }
    }
  }
  for (const [row, color, spread] of [[15, fungal, 0], [18, fungal, 0], [20, wand, 5], [27, sand, 6]]) {
    tunnel(27, row, -1, color, spread);
    tunnel(35, row, 1, color, spread);
  }

  function room(x: number, y: number, w: number, h: number, margin: number, top: number, bottom?: number) {
    // Zero margins still consume both draws.
    const left = x - rng.Random(0, margin);
    const right = x + w + rng.Random(0, margin);
    if (bottom === undefined) {
      for (let row = y; row < y + h; row++) pixels.fill(top, row * width + left, row * width + right);
      return;
    }
    const first = y + 1, last = y + h - 2;
    let cut = rng.Random(first, last);
    for (let col = left; col < right; col++) {
      for (let row = y; row < y + h; row++) pixels[row * width + col] = row < cut ? top : bottom;
      cut = Math.max(first, Math.min(last, cut + rng.Random(-1, 1)));
    }
  }
  room(32, 14, 3, 2, 0, coal);
  room(28, 15, 4, 1, 1, collapsed);
  if (nightmare) {
    room(28, 17, 4, 4, 2, snow);
    room(28, 22, 7, 4, 3, hiisi);
  } else {
    room(28, 17, 4, 2, 2, excavation);
    room(28, 20, 7, 6, 3, snow, hiisi);
  }
  room(28, 27, 7, 4, 4, upper, lower);
  room(28, 29, 7, 5, 4, lower, vault);
  if (!nightmare) room(29, 35, 11, 3, 0, crypt);
  if (level && level % 5 === 0) {
    const west = rng.Random(2, 6), east = rng.Random(1, 4);
    room(23, 15, west, 25, 0, 0xff3d3d3d);
    room(37 - east, 16, east, 22, 0, 0xff3d3d3d);
  }

  const orbs: BiomeLayout['orbs'] = [];
  for (let i = 0; i < (nightmare ? nightmareOrbs.length : orbNames.length); i++) {
    let x: number, y: number;
    if (nightmare || i < 2) {
      [x, y] = nightmareOrbs[i];
    } else {
      const [left, top, dx, dy] = randomOrbs[i - 2];
      x = left + rng.Random(0, dx);
      y = top + rng.Random(0, dy);
      if (i === 4 && (level === 3 || level >= 25)) y = 47;
    }
    pixels[y * width + x] = orbColors[i];
    orbs.push({ x, y, name: orbNames[i], type: 'item', item: 'orb', biome: 'orb_room' });
  }
  pixels[43 * width + 44] = 0xff50eed7;
  room(35, 38, 5, 2, 0, 0xff14eed7);
  pixels[40 * width + 37] = pixels[40 * width + 38] = 0xff14eed7;
  return orbs;
}
