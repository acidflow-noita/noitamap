import { GENERATOR_CONFIG } from '../../lib/noita-telescope-vm/js/generator_config.js';
import { SPAWN_COLORS_BY_BIOME, WANG_COLOR_TO_ID } from '../../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { K, setTopo2WorldOffX } from '../../lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js';
import { verticalMaterialSampler } from './plane-material-field';
import type { SpellGrid } from './spell-input';
import type { StaticTerrainMask } from './static-terrain-mask';
import { landingY, MAX_CARD_FALL, SCENE_SUPPORT } from './spell-landing';
import { bottomElevatorColumns } from './terrain-elevator';

const byColor = new Map<number, number>(WANG_COLOR_TO_ID as [number, number][]);
const spawns = new Map<number, Set<number>>();
const allSpawns = new Set<number>();
for (const [biome, colors] of SPAWN_COLORS_BY_BIOME as [number, number[]][]) {
  spawns.set(biome, new Set(colors));
  for (const color of colors) allSpawns.add(color);
}
const f = Math.fround, inv = f(1 / 255);
const start = (chunk: number) => Math.trunc(chunk * 512 / 10);

/** The marker worker only needs the cells under falling cards. Resolve
 * those cells from the original Wang regions, including the toroidal
 * four-neighbour vote in lattice_builder, without a second world grid. */
export function spellLattice(input: SpellGrid) {
  const w = input.worldSize, gw = start(w), gh = start(48);
  type Region = { data: Uint8Array; left: number; top: number; width: number; height: number; spawn: Set<number> };
  const chunks: Region[] = [];
  for (const layer of input.layers) {
    const color = GENERATOR_CONFIG[layer.biomeName as keyof typeof GENERATOR_CONFIG]?.color & 0xffffff;
    const region = { data: layer.buffer, left: start(layer.minX), top: start(layer.minY),
      width: layer.width, height: layer.mapH, spawn: spawns.get(color) ?? allSpawns };
    for (const pair of layer.validChunks) {
      const split = pair.indexOf(',');
      chunks[+pair.slice(0, split) + w * +pair.slice(split + 1)] = region;
    }
  }
  const tags = new Int32Array(256).fill(-2147483648), cov = new Float32Array(256), mat = new Uint16Array(256);
  const rgb = (data: Uint8Array, p: number) => data[p] << 16 | data[p + 1] << 8 | data[p + 2];
  const material = (data: Uint8Array, p: number) => (byColor.get(rgb(data, p)) ?? -1) + 1;
  function read(i: number, j: number) {
    const slot = (i & 15) + ((j & 15) << 4);
    // Raw grid coordinates fit in two signed shorts in every displayed
    // world. Wrap only cache misses, not each read during interpolation.
    const key = (i << 16) | (j & 65535);
    if (tags[slot] === key) return slot;
    tags[slot] = key;
    const x = (i % gw + gw) % gw, y = (j % gh + gh) % gh;
    cov[slot] = mat[slot] = 0;
    const r = chunks[((x * 10 + 9) >> 9) + w * ((y * 10 + 9) >> 9)];
    if (!r) return slot;
    const u = x - r.left, v = y - r.top;
    if (u < 0 || v < 0 || u >= r.width || v >= r.height) return slot;
    const row = r.width * 3, p = (v + 4) * row + 3 * u, data = r.data;
    const color = rgb(data, p), id = byColor.get(color);
    if (id !== undefined) {
      cov[slot] = id ? 1 : -1;
      mat[slot] = id + 1;
      return slot;
    }
    if (color && !r.spawn.has(color)) {
      const g = f(data[p + 1] * inv), b = f(data[p + 2] * inv);
      cov[slot] = f(f(f(g + b) + b) / 3);
      if (cov[slot]) return slot;
    }
    const a = material(data, p - 3 + (u === 0 ? row : 0));
    const b = material(data, p + 3 - (u + 1 === r.width ? row : 0));
    const c = material(data, p - row + (v === 0 ? row * r.height : 0));
    const d = material(data, p + row - (v + 1 === r.height ? row * r.height : 0));
    // The first material to reach two votes wins a tie.
    if (a && a === b) mat[slot] = a;
    else if (c && (c === a || c === b)) mat[slot] = c;
    else if (d && (d === a || d === b || d === c)) mat[slot] = d;
    else mat[slot] = a || b || c || d;
    return slot;
  }
  return { cval: (i: number, j: number) => cov[read(i, j)], mval: (i: number, j: number) => mat[read(i, j)] };
}

export function spellTerrain(input: SpellGrid, scenes: StaticTerrainMask[] = []) {
  const { pixels, worldSize: w } = input;
  const grid = spellLattice(input), center = w * 256;
  const sky = verticalMaterialSampler(grid, x => pixels[x] & 0xffffff, w);
  const hell = verticalMaterialSampler(grid, x => pixels[47 * w + x] & 0xffffff, w);
  const elevators = bottomElevatorColumns(input.layers, pixels, w);
  const near: StaticTerrainMask[] = [];
  let sample = sky, interior: number | undefined;
  function at(x: number, y: number) {
    for (let i = near.length - 1; i >= 0; i--) {
      const room = near[i], row = y - room.y;
      if (row < 0 || row >= room.height) continue;
      const p = row * room.width + x - room.x, bit = 1 << (p & 7);
      if (room.bits[p >> 3] & bit) return SCENE_SUPPORT;
      if (room.airBits && room.airBits[p >> 3] & bit) return 0;
    }
    return sample(x, y, interior);
  }
  return (x: number, y: number) => {
    const column = (((x + center) >> 9) % w + w) % w;
    if (y >= 17408 && y < 81 * 512 && elevators.includes(column)) return y;
    const dx = (x + center) & 511;
    const above = y < -7168;
    sample = above ? sky : hell;
    interior = dx >= 42 && dx <= 470 ? pixels[column + (above ? 0 : 47 * w)] & 0xffffff : undefined;
    near.length = 0;
    for (const room of scenes) {
      if (x >= room.x && x < room.x + room.width && y < room.y + room.height && y + MAX_CARD_FALL >= room.y) near.push(room);
    }
    const old = K.worldOffX;
    if (center === old) return landingY(x, y, at);
    setTopo2WorldOffX(center);
    try { return landingY(x, y, at); }
    finally { setTopo2WorldOffX(old); }
  };
}
