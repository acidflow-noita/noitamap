import type { AtlasEntry, MarkerItem } from './marker-projection';
import type { PackedMarkers } from './marker-records';
import type { GenerationResult, TileLayer } from './telescope-adapter';
import { directions, extensions } from './lukki-shape.js';
import { poses, reaches } from '../data/lukki-contacts.json';
import type { WorldKernel } from './world-kernel';
import { lukkiKeys, readLukkiPoses } from './lukki-records';

type Region = { width: number; minX: number; minY: number; validChunks: Set<string>; buffer: Uint8Array };
export type LukkiInput = {
  layers: Region[];
  worldSize: number;
  worldCenter: number;
  saved?: Record<number, string>;
};

// A marker worker needs only the Wang bytes in the jungle and the lair.
// In particular never clone the layer canvases, material atlas or POI trees.
export function lukkiInput(result: GenerationResult, skip: boolean): LukkiInput | undefined {
  if (skip) return;
  const { worldSize, worldCenter, lukkiPoses: saved } = result;
  if (saved) return { layers: [], worldSize, worldCenter, saved };
  const layers: Region[] = [];
  for (const source of result.tileLayers ?? []) {
    if (!source.biomeName?.startsWith('rainforest') || !source.buffer) continue;
    const { width, minX, minY, validChunks, buffer } = source as TileLayer & Region;
    if (validChunks) layers.push({ width, minX, minY, validChunks, buffer });
  }
  if (layers.length) return { layers, worldSize, worldCenter };
}

type Body = { key: string; x: number; y: number; pw: number; row: number; length: number; count: number; walkers: number };
const steps = extensions.length;
const size = steps * directions;
const frames = Object.fromEntries(lukkiKeys.map(key => [key,
  [...Array.from({ length: size }, (_, code) => key + '/' + code), key + '/body']]));
// Both implementations read the same baked offsets in 1/256 of a Wang cell.
const points = Int16Array.from(poses.flat(2));
const weights = Uint16Array.from({ length: 256 }, (_, i) => (i * i * (768 - 2 * i) + 32768) >> 16);
function initialState(body: Body) {
  // Gameplay uses the current animation RNG stream, which changes with
  // simulation order. Start a local, repeatable stream for the map.
  return (Math.imul(body.x, 73856093) ^ Math.imul(body.y, 19349663)) >>> 0;
}

function nativePoses(input: LukkiInput, bodies: Body[], kernel?: WorldKernel) {
  if (!kernel?.lukki_poses) return;
  const { worldSize, worldCenter, layers } = input;
  const chunks = worldSize * 48, table = chunks * 8;
  const start = table + points.byteLength;
  let offset = start + bodies.length * 20;
  const length = offset + layers.reduce((sum, region) => sum + region.buffer.byteLength, 0);
  const address = kernel.input_ptr(length);
  if (!address) return;
  const bytes = new Uint8Array(kernel.memory.buffer, address, length);
  const words = new Int32Array(bytes.buffer, address, offset / 4);
  words.fill(0, 0, chunks * 2);
  bytes.set(new Uint8Array(points.buffer), table);
  for (const { width, minX, minY, validChunks, buffer } of layers) {
    bytes.set(buffer, offset);
    const base = offset + 3 * ((4 - Math.trunc(minY * 512 / 10)) * width - Math.trunc(minX * 512 / 10));
    for (const pair of validChunks) {
      const comma = pair.indexOf(',');
      const chunk = +pair.slice(0, comma) + worldSize * +pair.slice(comma + 1);
      if (chunk >= 0 && chunk < chunks) {
        words[chunk * 2] = base;
        words[chunk * 2 + 1] = width;
      }
    }
    offset += buffer.byteLength;
  }
  let i = start / 4;
  for (const body of bodies) {
    words[i++] = body.x + (worldCenter - body.pw * worldSize) * 512;
    words[i++] = body.y + 7168;
    words[i++] = body.length;
    words[i++] = body.count | (body.walkers << 8);
    words[i++] = initialState(body);
  }
  if (kernel.lukki_poses(worldSize, steps, bodies.length))
    return new Uint8Array(kernel.memory.buffer, kernel.output_ptr(), bodies.length * 8);
}

// Each footprint fits a 32x32 window of the joint Wang lattice. Keep one
// scratch window for the whole job. A cell is ten world pixels across.
function terrain(input: LukkiInput) {
  const { worldSize, worldCenter } = input;
  const chunks: { data: Uint8Array; width: number; base: number }[] = [];
  for (const { width, minX, minY, buffer, validChunks } of input.layers) {
    const base = (4 - Math.trunc(minY * 512 / 10)) * width - Math.trunc(minX * 512 / 10);
    const region = { width, base, data: buffer };
    for (const pair of validChunks) {
      const comma = pair.indexOf(',');
      chunks[+pair.slice(0, comma) + worldSize * +pair.slice(comma + 1)] = region;
    }
  }
  const samples = new Uint8Array(32 * 32);
  const valid = new Uint8Array(32 * 32);
  let cx = 0, cy = 0;
  function prepare(body: Body) {
    const x = (body.x + (worldCenter - body.pw * worldSize) * 512 + .5) / 10;
    const y = (body.y + 7168 + .5) / 10;
    const left = Math.floor(x) - 15, top = Math.floor(y) - 15;
    cx = Math.round((x - left) * 256); cy = Math.round((y - top) * 256);
    const extent = Math.ceil(body.length * 1.15 / 10) + 1;
    for (let j = 15 - extent; j <= 15 + extent; j++) {
      const gy = j + top, row = ((gy * 10 + 9) >> 9) * worldSize;
      for (let i = 15 - extent; i <= 15 + extent; i++) {
        const gx = i + left, index = j * 32 + i;
        const r = chunks[row + ((gx * 10 + 9) >> 9)];
        valid[index] = +!!r;
        if (!r) { samples[index] = 255; continue; }
        const k = (r.base + gy * r.width + gx) * 3, a = r.data;
        const red = a[k], green = a[k + 1], blue = a[k + 2];
        // The grayscale ramp is coverage. Only authored jungle solids
        // (soil, dark soil, darkness and wood) add support. In particular
        // water and colored enemy/scene triggers cannot hold a foot.
        const rgb = (red << 16) | (green << 8) | blue;
        // The procedural soil band starts at 0.7 density. Scale that to
        // the same midpoint as an explicitly painted material (0.5).
        samples[index] = red === green && green === blue ? Math.round(green * 5 / 7) :
          rgb === 0x708040 || rgb === 0xaf8040 || rgb === 0x563e66 || rgb === 0x413f24 ? 255 : 0;
      }
    }
    return valid[Math.round(cx / 256) + Math.round(cy / 256) * 32] !== 0;
  }
  function blocked(dx: number, dy: number, threshold = 128) {
    const x = cx + dx, y = cy + dy;
    const k = (x >> 8) + (y >> 8) * 32;
    const u = weights[x & 255], v = weights[y & 255];
    const up = samples[k] * (256 - u) + samples[k + 1] * u;
    const down = samples[k + 32] * (256 - u) + samples[k + 33] * u;
    return up * (256 - v) + down * v >= threshold * 65536;
  }
  const options = new Uint8Array(directions), ground = new Uint8Array(directions);
  return function choose(body: Body) {
    if (!prepare(body)) return;
    const entries = poses[reaches.indexOf(body.length)];
    for (let slot = 0; slot < directions; slot++) {
      const start = slot * steps;
      let tier = 0;
      for (; tier < steps; tier++) {
        const foot = entries[start + tier];
        if (blocked(foot[2], foot[3])) break;
      }
      const last = entries[start + steps - 1];
      const hit = tier < steps || blocked(Math.trunc(last[2] * 115 / 94), Math.trunc(last[3] * 115 / 94));
      let fit = Math.max(0, tier - 1);
      // For a short step onto soft soil let the foot land on its
      // surface. Hard materials stop the leg on their near side.
      if (tier > 0 && tier < steps) {
        const a = entries[start + fit], b = entries[start + tier];
        const k = ((cx + b[2]) >> 8) + ((cy + b[3]) >> 8) * 32;
        if ((b[2] - a[2]) ** 2 + (b[3] - a[3]) ** 2 <= 205 * 205 &&
            Math.max(samples[k], samples[k + 1], samples[k + 32], samples[k + 33]) < 255 && !blocked(b[2], b[3], 157)) fit = tier;
      }
      // Unlike moving game sprites the map will stay in this pose.
      // Reject a contact if either segment would cut through an obstacle.
      for (; fit >= 0; fit--) {
        const [x, y, u, v] = entries[start + fit];
        if (!blocked(x + (x >> 3), y + (y >> 3), 70) && !blocked(x >> 1, y >> 1, 70) &&
            !blocked((x + u) >> 1, (y + v) >> 1, 70)) break;
      }
      options[slot] = start + Math.max(0, fit);
      ground[slot] = fit < 0 ? 0 : hit && fit + 2 >= tier ? 2 : 1;
    }
    // Static first placement of each leg. No movement direction exists
    // yet, so the native directional penalty is identical for every ray.
    let state = initialState(body), sx = 0, sy = 0, used = 0;
    function random() {
      state = (Math.imul(state, 214013) + 2531011) >>> 0;
      return state >>> 16 & 32767;
    }
    const ids: number[] = [];
    const half = Math.round(body.length * 12.8);
    for (let leg = 0; leg < body.count; leg++) {
      let best = -1, score = Infinity;
      const angle = random() * directions;
      // IKLimbsAnimator tests ten jittered sectors. Walker components
      // instead try contacts in a widening cone along gravity.
      const walker = leg < body.walkers;
      for (let sample = 0; sample < 10; sample++) {
        const jitter = random() - 16384;
        const slot = walker ? Math.floor(directions / 4 + jitter * (sample + 1) / 65536)
          : (Math.floor((angle + jitter * 1.332) / 32768 + .5) + sample * 2 + directions) % directions;
        if (used & (1 << slot) || !ground[slot]) continue;
        const point = entries[options[slot]];
        const u = point[2], v = point[3];
        if (walker) {
          if (ground[slot] === 2 && ids.every(id => {
            const other = entries[id];
            return (u - other[2]) ** 2 + (v - other[3]) ** 2 >= 410 * 410;
          })) { best = slot; break; }
          if (best < 0 || ground[slot] > ground[best]) best = slot;
          continue;
        }
        // Inverse square of the game's score. A step longer than half
        // a limb costs 0.25, a missed attachment costs 0.75.
        const cost = ((sx + u) ** 2 + (sy + v) ** 2) *
          (u * u + v * v > half * half ? 16 : 1) * (ground[slot] === 2 ? 9 : 16);
        if (cost < score) { best = slot; score = cost; }
      }
      // A detached, near-full-length leg is the next one the animator
      // reconsiders. For a stationary snapshot search the remaining rays
      // before leaving such a leg suspended in air.
      if (best < 0 || (ground[best] < 2 && options[best] % steps === steps - 1)) {
        for (let j = 0; j < directions; j++) {
          const i = ((angle >> 15) + j) % directions;
          if (used & (1 << i)) continue;
          if (best < 0 || ground[i] > ground[best]) best = i;
          if (ground[best] === 2) break;
        }
      }
      const code = options[best];
      ids.push(code);
      used |= 1 << best;
      sx += entries[code][2]; sy += entries[code][3];
    }
    return ids;
  };
}

/** Runs once before the first overview and before persistence. The renderer
 * and IDB restore path only see ordinary, already placed atlas layers. */
export function placeLukki(input: LukkiInput | undefined, atlas: Record<string, AtlasEntry>,
  data: PackedMarkers | MarkerItem[], kernel?: WorldKernel, rows?: number[]) {
  if (!input) return;
  const bodies: Body[] = [];
  function add(row: number, key: string, pw: number, x: number, y: number, shape: readonly number[]) {
    bodies.push({ row, key, pw, x: Math.round(x), y: Math.round(y), length: shape[0], count: shape[1], walkers: shape[2] });
  }
  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) {
      const item: MarkerItem = data[i], key = item.spriteKey;
      if (typeof key !== 'string') continue;
      const shape = atlas[key]?.lukki;
      if (shape) add(i, key, item.pw, item.osdX, item.osdY, shape);
    }
  } else if (rows) {
    const { references, coordinates, sprites } = data;
    for (const i of rows) {
      const key = sprites[references[i + 4]] as string;
      add(i, key, references[i], coordinates[i], coordinates[i + 1], atlas[key].lukki!);
    }
  } else {
    const { references, coordinates, sprites } = data;
    const shapes = sprites.map(key => typeof key === 'string' && atlas[key]?.lukki);
    for (let i = 0; i < references.length; i += 6) {
      const ref = references[i + 4], shape = shapes[ref];
      if (shape) add(i, sprites[ref] as string, references[i], coordinates[i], coordinates[i+1], shape);
    }
  }
  if (!bodies.length) return;
  const native = input.layers.length ? nativePoses(input, bodies, kernel) : undefined;
  const choose = input.saved ? readLukkiPoses(input.saved, input.worldSize) :
    !native && input.layers.length ? terrain(input) : undefined;
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    const ids = native ?? choose?.(body);
    const offset = native ? i * 8 : 0;
    if (!ids || ids[offset] === 255) continue;
    const names = frames[body.key];
    const keys = new Array<string>(body.count + 2);
    keys[0] = body.key;
    for (let j = 0; j < body.count; j++) keys[j + 1] = names[ids[offset + j]];
    keys[body.count + 1] = names[size];
    if (Array.isArray(data)) data[body.row].spriteKey = keys;
    else data.references[body.row + 4] = data.sprites.push(keys) - 1;
  }
  return bodies.length;
}
