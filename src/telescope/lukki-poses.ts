import { resolveCellFull } from '../../lib/noita-telescope-vm/js/engine_resolve/chunk_wobble.js';
import type { AtlasEntry, MarkerItem, MarkerLayers } from './marker-projection';
import type { PackedMarkers } from './marker-records';
import { latticePitch, type LukkiInput } from './lukki-input';
import { directions, extensions } from './lukki-shape.js';
import { poses, rays, reaches, tips } from '../data/lukki-contacts.json';
import { lukkiCell, lukkiSeam, lukkiSeamCell, lukkiSolid } from './lukki-contact';
import type { WorldKernel } from './world-kernel';
import { lukkiKeys, readLukkiPoses } from './lukki-records';
import type { StaticTerrainMask } from './static-terrain-mask';

type Body = { key: string; x: number; y: number; pw: number; row: number; length: number; count: number; walkers: number;
  radius: number; rooms?: StaticTerrainMask[] };

// The material field wobbles at biome boundaries. The captured rock under
// it occupies the whole 512 px chunk, even where that field returns air.
// Pass the same physical boundary to the contact solver and sprite clipper.
// Later room stamps can still carve openings through it.
let rockBits: Uint8Array | undefined;
function linkRockWalls(bodies: Body[], { walls, worldCenter, worldSize }: LukkiInput) {
  if (!walls) return;
  for (const body of bodies) {
    const r = Math.ceil(body.length * 1.15) + 2;
    for (let y = (body.y - r) >> 9; y <= (body.y + r) >> 9; y++) {
      for (let x = (body.x - r) >> 9; x <= (body.x + r) >> 9; x++) {
        const column = ((x + worldCenter) % worldSize + worldSize) % worldSize;
        if (!walls[(y + 14) * worldSize + column]) continue;
        (body.rooms ??= []).push({ x: x * 512, y: y * 512, width: 512, height: 512,
          bits: rockBits ??= new Uint8Array(512 * 512 / 8).fill(255) });
      }
    }
  }
}

// Index the short list of bodies, not thousands of repeated room placements.
// A limb can reach a stamp from outside it. Bodies and stamps are in absolute
// world pixels, unlike the procedural grid which wraps between worlds.
function linkRooms(bodies: Body[], rooms: StaticTerrainMask[]) {
  const buckets = new Map<number, Body[]>();
  for (const b of bodies) {
    const key = (b.x >> 9) * 1024 + (b.y >> 9);
    const list = buckets.get(key);
    if (list) list.push(b); else buckets.set(key, [b]);
  }
  for (const room of rooms) {
    const { x, y, width, height } = room;
    for (let i = (x - 140) >> 9; i <= (x + width + 140) >> 9; i++) {
      for (let j = (y - 140) >> 9; j <= (y + height + 140) >> 9; j++) {
        const list = buckets.get(i * 1024 + j);
        if (!list) continue;
        for (const b of list) {
          const r = Math.ceil(b.length * 1.15) + 2;
          if (x <= b.x + r && x + width > b.x - r && y <= b.y + r && y + height > b.y - r)
            (b.rooms ??= []).push(room);
        }
      }
    }
  }
}
const steps = extensions.length;
const size = steps * directions;
const frames = Object.fromEntries(lukkiKeys.map(key => [key,
  [...Array.from({ length: size }, (_, code) => key + '/' + code), key + '/body']]));
// Both implementations read the same baked offsets in 1/256 of a Wang cell.
const points = Int16Array.from(poses.flat(2));
const slopes = Int16Array.from(rays.flat());
const feet = Int8Array.from(lukkiKeys.flatMap(key => tips[key as keyof typeof tips]));
const weights = Uint16Array.from({ length: 256 }, (_, i) => (i * i * (768 - 2 * i) + 32768) >> 16);
function initialState(body: Body) {
  // Gameplay uses the current animation RNG stream, which changes with
  // simulation order. Start a local, repeatable stream for the map.
  return (Math.imul(body.x, 73856093) ^ Math.imul(body.y, 19349663)) >>> 0;
}

// The last material write wins. Transparent pixels preserve the earlier
// scene or, if none claimed the pixel, the underlying Wang terrain.
function sceneCell(body: Body, x: number, y: number, clearance = body.radius) {
  const rooms = body.rooms!;
  for (let i = rooms.length - 1; i >= 0; i--) {
    const m = rooms[i];
    const u = x + body.x - m.x, v = y + body.y - m.y;
    if (u < 0 || v < 0 || u >= m.width || v >= m.height) continue;
    const bit = u + v * m.width, flag = 1 << (bit & 7);
    if (m.airBits && (m.airBits[bit >> 3] & flag)) return false;
    if (m.bits[bit >> 3] & flag) return x * x + y * y >= clearance * clearance;
  }
}

// A thick knee can graze a solid even with a clear centerline. For a spawn
// embedded in a later stamp there may be no unobstructed stance at all.
// Clip only those limb pixels, retaining the body as the POI's anchor.
const occupied = new WeakMap<AtlasEntry, string>();
function visibleLegs(body: Body, keys: MarkerLayers, atlas: Record<string, AtlasEntry>) {
  let cuts: number[] | undefined;
  for (let i = 1; i < keys.length; i++) {
    const part = atlas[keys[i]];
    const { w, h } = part;
    const ox = (part.ox ?? 0) - (keys.legOffsets?.[2 * i - 2] ?? 0);
    const oy = (part.oy ?? 0) - (keys.legOffsets?.[2 * i - 1] ?? 0);
    let hidden: Uint8Array | undefined;
    if (i < keys.length - 1) for (const room of body.rooms!) {
      const x0 = room.x - body.x + ox, y0 = room.y - body.y + oy;
      const left = Math.max(0, x0), top = Math.max(0, y0);
      const right = Math.min(w, x0 + room.width), bottom = Math.min(h, y0 + room.height);
      if (left >= right || top >= bottom) continue;
      let map = occupied.get(part);
      if (!map) occupied.set(part, map = atob(part.multipart!));
      const stride = Math.ceil(w / 4);
      for (let y = top; y < bottom; y++) {
        const row = (y - y0) * room.width - x0;
        for (let x = left; x < right;) {
          const bit = row + x;
          if (!room.bits[bit >> 3]) { x += 8 - (bit & 7); continue; }
          const cell = (y >> 2) * stride + (x >> 2);
          if (!(map.charCodeAt(cell >> 3) & (1 << (cell & 7)))) { x += 4 - (x & 3); continue; }
          // Physics clears a pocket at spawn. The map still paints the
          // original stamp, so clip against its pixels even in that pocket.
          if ((room.bits[bit >> 3] & (1 << (bit & 7))) && sceneCell(body, x - ox, y - oy, 0)) {
            hidden ??= new Uint8Array(w * h);
            hidden[y * w + x] = 1;
          }
          x++;
        }
      }
    }
    if (!hidden) { cuts?.push(i, 0, 0, w, h); continue; }
    if (!cuts) {
      cuts = [];
      for (let j = 1; j < i; j++) cuts.push(j, 0, 0, atlas[keys[j]].w, atlas[keys[j]].h);
    }
    // Coalesce identical spans vertically. Unaffected layers stay one quad.
    const previous = new Int32Array(w).fill(-1);
    for (let y = 0; y < h; y++) {
      let x = 0;
      while (x < w) {
        while (x < w && hidden[y * w + x]) x++;
        const start = x;
        while (x < w && !hidden[y * w + x]) x++;
        if (start === x) break;
        const p = previous[start];
        if (p >= 0 && cuts[p + 3] === x - start && cuts[p + 2] + cuts[p + 4] === y) cuts[p + 4]++;
        else { previous[start] = cuts.length; cuts.push(i, start, y, x - start, 1); }
      }
    }
  }
  if (cuts) keys.visibleRects = Uint8Array.from(cuts);
}

const pixel = (value: number) => (value * 10 + 128) >> 8;

// March the whole segment, including one-pixel dividers between samples.
function crosses(body: Body, x: number, y: number, u: number, v: number) {
  const x0 = pixel(x), y0 = pixel(y);
  const dx = pixel(u) - x0, dy = pixel(v) - y0;
  const n = Math.max(Math.abs(dx), Math.abs(dy));
  for (let i = 1; i <= n; i++) {
    if (sceneCell(body, x0 + Math.round(i * dx / n), y0 + Math.round(i * dy / n))) return true;
  }
  return false;
}

function nativePoses(input: LukkiInput, bodies: Body[], kernel?: WorldKernel) {
  if (!kernel?.lukki_poses) return;
  const { worldSize, worldCenter, layers } = input;
  const chunks = worldSize * 48, table = chunks * 16;
  const start = table + points.byteLength + slopes.byteLength + feet.byteLength;
  let offset = start + bodies.length * 28;
  let descriptors = offset;
  for (const body of bodies) if (body.rooms) offset += 4 + 24 * body.rooms.length;
  const masks = new Map<Uint8Array, number>();
  for (const body of bodies) if (body.rooms) for (const room of body.rooms) {
    for (const bits of [room.bits, room.airBits]) if (bits && !masks.has(bits)) {
      masks.set(bits, offset);
      offset += bits.byteLength;
    }
  }
  const length = offset + layers.reduce((sum, region) => sum + region.buffer.byteLength, 0);
  const address = kernel.input_ptr(length);
  if (!address) return;
  const bytes = new Uint8Array(kernel.memory.buffer, address, length);
  const words = new Int32Array(bytes.buffer, address, Math.floor(offset / 4));
  for (const [bits, begin] of masks) bytes.set(bits, begin);
  words.fill(0, 0, chunks * 4);
  if (input.walls) for (let i = 0; i < chunks; i++) {
    if (input.walls[i]) words[i * 4 + 1] = -1;
  }
  bytes.set(new Uint8Array(points.buffer), table);
  bytes.set(new Uint8Array(slopes.buffer), table + points.byteLength);
  bytes.set(feet, table + points.byteLength + slopes.byteLength);
  for (const { width, minX, minY, validChunks, buffer } of layers) {
    bytes.set(buffer, offset);
    const base = offset + 3 * ((4 - Math.trunc(minY * 512 / 10)) * width - Math.trunc(minX * 512 / 10));
    for (const pair of validChunks) {
      const comma = pair.indexOf(',');
      const chunk = +pair.slice(0, comma) + worldSize * +pair.slice(comma + 1);
      if (chunk >= 0 && chunk < chunks) {
        words[chunk * 4] = base;
        words[chunk * 4 + 1] = width;
        words[chunk * 4 + 2] = offset;
        words[chunk * 4 + 3] = offset + buffer.byteLength;
      }
    }
    offset += buffer.byteLength;
  }
  let i = start / 4;
  for (const body of bodies) {
    words[i++] = body.x + worldCenter * 512 - body.pw * latticePitch(worldSize);
    words[i++] = body.y + 7168;
    words[i++] = body.length;
    words[i++] = body.count | (body.walkers << 8) | (body.radius << 16) | (lukkiKeys.indexOf(body.key) << 24);
    words[i++] = initialState(body);
    words[i++] = body.rooms ? descriptors : 0;
    words[i++] = body.x;
    if (body.rooms) {
      let p = descriptors / 4;
      words[p++] = body.rooms.length;
      for (const m of body.rooms) {
        words[p++] = m.x - body.x;
        words[p++] = m.y - body.y;
        words[p++] = m.width;
        words[p++] = m.height;
        words[p++] = masks.get(m.bits)!;
        words[p++] = m.airBits ? masks.get(m.airBits)! : 0;
      }
      descriptors = p * 4;
    }
  }
  if (kernel.lukki_poses(worldSize, steps, bodies.length))
    return new Uint8Array(kernel.memory.buffer, kernel.output_ptr(), bodies.length * 24);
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
  const walls = { w: worldSize, colorAt: (x: number, y: number) => input.walls![y * worldSize + x] };
  const edge = { color: 0 };
  const noise = () => true;
  let border = false;
  function rock(dx: number, dy: number) {
    resolveCellFull(walls, current.x + dx, current.y + dy, noise, edge);
    return !!edge.color;
  }
  const samples = new Uint8Array(32 * 32);
  const cells = new Uint16Array(32 * 32);
  let cx = 0, cy = 0, current: Body;
  function prepare(body: Body) {
    current = body;
    const x = (body.x + worldCenter * 512 - body.pw * latticePitch(worldSize) + .5) / 10;
    const y = (body.y + 7168 + .5) / 10;
    const left = Math.floor(x) - 15, top = Math.floor(y) - 15;
    cx = Math.round((x - left) * 256); cy = Math.round((y - top) * 256);
    const extent = Math.min(15, Math.ceil(body.length * 1.15 / 10) + 2);
    let covered = false;
    border = false;
    if (input.walls) {
      const r = body.length + 44;
      const mid = body.x + worldCenter * 512 - body.pw * worldSize * 512;
      for (let j = (body.y + 7168 - r) >> 9; j <= (body.y + 7168 + r) >> 9; j++)
        for (let i = (mid - r) >> 9; i <= (mid + r) >> 9; i++)
          border ||= !!walls.colorAt((i + worldSize) % worldSize, Math.max(0, Math.min(j, 47)));
    }
    for (let j = 15 - extent; j <= 15 + extent; j++) {
      const gy = j + top, row = ((gy * 10 + 9) >> 9) * worldSize;
      for (let i = 15 - extent; i <= 15 + extent; i++) {
        const gx = i + left, index = j * 32 + i;
        const chunk = row + ((gx * 10 + 9) >> 9), r = chunks[chunk];
        if (!r) {
          const wall = input.walls?.[chunk];
          samples[index] = wall ? 0 : 255;
          cells[index] = wall ? 0 : 0xffff;
          continue;
        }
        covered = true;
        const k = (r.base + gy * r.width + gx) * 3, a = r.data;
        const red = a[k], green = a[k + 1], blue = a[k + 2];
        // The grayscale ramp is coverage. Only authored jungle solids
        // (soil, dark soil and wood) add support. In particular
        // water and colored enemy/scene triggers cannot hold a foot.
        const rgb = (red << 16) | (green << 8) | blue;
        const cell = lukkiCell(rgb);
        cells[index] = !cell && lukkiSeam(gx, gy) ? lukkiSeamCell(a, r.width, k) : cell;
        // The procedural soil band starts at 0.7 density. Scale that to
        // the same midpoint as an explicitly painted material (0.5).
        samples[index] = red === green && green === blue ? Math.round(green * 5 / 7) :
          rgb === 0x708040 || rgb === 0xaf8040 || rgb === 0x413f24 ? 255 : 0;
      }
    }
    return covered || !!body.rooms;
  }
  function blocked(dx: number, dy: number, threshold = 128) {
    if (current.rooms) {
      const cell = sceneCell(current, pixel(dx), pixel(dy));
      if (cell !== undefined) return cell;
    }
    if (border && rock(pixel(dx), pixel(dy))) return true;
    const x = cx + dx, y = cy + dy;
    const k = (x >> 8) + (y >> 8) * 32;
    const u = weights[x & 255], v = weights[y & 255];
    const up = samples[k] * (256 - u) + samples[k + 1] * u;
    const down = samples[k + 32] * (256 - u) + samples[k + 33] * u;
    return up * (256 - v) + down * v >= threshold * 65536;
  }
  const options = new Uint8Array(directions), ground = new Uint8Array(directions);
  const shifts = new Int8Array(2 * directions);
  const pending = new Uint8Array(directions);
  const fallback = new Uint8Array(directions);
  return function choose(body: Body) {
    if (!prepare(body)) return;
    const entries = poses[reaches.indexOf(body.length)];
    const ends = tips[body.key as keyof typeof tips];
    const center = worldCenter * 512;
    const left = Math.floor((body.x + center) / 10) - 15;
    const top = Math.floor((body.y + 7168) / 10) - 15;
    function clear(kx: number, ky: number, tx: number, ty: number, dx: number, dy: number) {
      // Test the outside of the knee as well as the center of the shank.
      // A noise notch can put the foot on the far side of a narrow lip.
      if (solid(kx, ky) || solid((kx + tx) >> 1, (ky + ty) >> 1)) return false;
      const length = Math.max(Math.abs(kx - tx), Math.abs(ky - ty));
      if (length > 5 && solid(tx + Math.round((kx - tx) * 3 / length), ty + Math.round((ky - ty) * 3 / length))) return false;
      if (body.length < 80) return !blocked(q(kx + ((kx - dx) >> 3)), q(ky + ((ky - dy) >> 3)), 104);
      if (blocked(q((kx + dx) >> 1), q((ky + dy) >> 1), 90)) return false;
      if (length > 32 && blocked(q((kx + tx) >> 1), q((ky + ty) >> 1), 90)) return false;
      return !blocked(q(kx + ((kx - dx) >> 3)), q(ky + ((ky - dy) >> 3)), 83)
        || !solid(kx + ((kx - dx) >> 4), ky + ((ky - dy) >> 4));
    }
    const q = (px: number) => Math.round(px * 25.6);
    function solid(x: number, y: number) {
      if (x * x + y * y < body.radius * body.radius) return false;
      const room = body.rooms && sceneCell(body, x, y);
      return room ?? ((border && rock(x, y)) || lukkiSolid(cells, left, top, body.x + x, body.y + y, center));
    }

    // Find the last air pixel next to the surface. A 1.15-length search
    // ray can reach past the foot, so a ray hit alone is not a foothold.
    // Allow a small shift only while the base still meets the body sprite.
    function attach(slot: number, initial: number) {
      const [rx, ry] = rays[slot];
      for (let attempt = 0, tier = initial; attempt < 2 && tier >= 0 && tier < steps; attempt++) {
        const code = slot * steps + tier, k = code * 8;
        const x = ends[k], y = ends[k + 1];
        const buried = solid(x, y);
        // First use the original ray. At a grazing contact try the wall
        // and floor normals as well. Each bracket ends at a tested socket.
        for (let scan = 0; scan < 3; scan++) {
          const ax = scan === 0 ? rx : scan === 1 ? 256 : 0;
          const ay = scan === 0 ? ry : scan === 1 ? 0 : 256;
          const min = ends[k + 2 + scan * 2], max = ends[k + 3 + scan * 2];
          const at = (d: number) => solid(x + ((d * ax + 128) >> 8), y + ((d * ay + 128) >> 8));
          let air = 0, rock = 0;
          if (buried) {
            if (min && !at(min)) air = min;
            else if (scan && max && !at(max)) air = max;
            else continue;
          } else {
            if (at(max + 1)) rock = max + 1;
            else if (scan && at(min - 1)) rock = min - 1;
            else continue;
          }
          while (Math.abs(air - rock) > 1) {
            const mid = (air + rock) >> 1;
            if (at(mid)) rock = mid;
            else air = mid;
          }
          const dx = (air * ax + 128) >> 8, dy = (air * ay + 128) >> 8;
          const [u, v] = entries[code];
          const kneeX = pixel(u) + dx, kneeY = pixel(v) + dy;
          const footX = x + dx, footY = y + dy;
          if (!clear(kneeX, kneeY, footX, footY, dx, dy)) continue;
          if (body.rooms && (crosses(body, q(dx), q(dy), u + q(dx), v + q(dy)) ||
            crosses(body, q(kneeX), q(kneeY), q(footX), q(footY)))) continue;
          options[slot] = code;
          shifts[slot * 2] = dx;
          shifts[slot * 2 + 1] = dy;
          return true;
        }
        tier += buried ? -1 : 1;
      }
      return false;
    }
    shifts.fill(0);
    for (let slot = 0; slot < directions; slot++) {
      const start = slot * steps;
      let tier = 0;
      let previousX = 0, previousY = 0, wall = false;
      for (; tier < steps; tier++) {
        const foot = entries[start + tier];
        if (body.rooms && crosses(body, previousX, previousY, foot[2], foot[3])) { wall = true; break; }
        if (blocked(foot[2], foot[3])) break;
        previousX = foot[2]; previousY = foot[3];
      }
      const last = entries[start + steps - 1];
      const hit = tier < steps || blocked(Math.trunc(last[2] * 115 / 94), Math.trunc(last[3] * 115 / 94));
      let fit = Math.max(0, tier - 1);
      // For a short step onto soft soil let the foot land on its
      // surface. Hard materials stop the leg on their near side.
      if (!wall && tier > 0 && tier < steps) {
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
            !blocked((x + u) >> 1, (y + v) >> 1, 70) &&
            (!body.rooms || (!crosses(body, 0, 0, x, y) && !crosses(body, x, y, u, v)))) break;
      }
      options[slot] = start + Math.max(0, fit);
      const initial = fit < 0 ? Math.max(0, tier - 1) : fit;
      fallback[slot] = fit < 0 ? 0 : 1;
      ground[slot] = hit ? 2 : fallback[slot];
      pending[slot] = initial;
    }
    // Static first placement of each leg. No movement direction exists
    // yet, so the native directional penalty is identical for every ray.
    let state = initialState(body), sx = 0, sy = 0, used = 0;
    function random() {
      state = (Math.imul(state, 214013) + 2531011) >>> 0;
      return state >>> 16 & 32767;
    }
    const ids = new Uint8Array(24);
    const half = Math.round(body.length * 12.8);
    for (let leg = 0; leg < body.count; leg++) {
      const checkpoint = state;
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
          if (ground[slot] === 2 && ids.subarray(0, leg).every(id => {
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
        if (best < 0 || ground[slot] > ground[best] || (ground[slot] === ground[best] && cost < score)) {
          best = slot; score = cost;
        }
      }
      // A detached, near-full-length leg is the next one the animator
      // reconsiders. For a stationary snapshot search the remaining rays
      // before leaving such a leg suspended in air.
      if (best < 0 || ground[best] < 2) {
        for (let j = 0; j < directions; j++) {
          const i = ((angle >> 15) + j) % directions;
          if (used & (1 << i)) continue;
          if (best < 0 || ground[i] > ground[best]) best = i;
          if (ground[best] === 2) break;
        }
      }
      // Only resolve the selected direction. Failed probes retain the
      // original free pose. Replay this limb's trial with the same jitter.
      if (ground[best] === 2 && !attach(best, pending[best])) {
        ground[best] = fallback[best];
        state = checkpoint;
        leg--;
        continue;
      }
      // In a pocket narrower than the bent leg, several limbs can reach
      // the same surface. Tuck a free leg into a neighbouring clear sector.
      let code = options[best];
      if (!ground[best]) {
        for (let j = 1; j < directions; j++) {
          const i = (best + (j % 2 ? -1 : 1) * Math.ceil(j / 2) + directions) % directions;
          if (!ground[i]) continue;
          const tier = options[i] - i * steps;
          let n = tier;
          while (--n >= 0) {
            const index = i * steps + n;
            const [x, y, u, v] = entries[index];
            if (ids.subarray(0, leg).includes(index) || blocked(x, y, 70) || blocked(u, v) ||
                (body.rooms && (crosses(body, 0, 0, x, y) || crosses(body, x, y, u, v)))) continue;
            code = index;
            break;
          }
          if (n >= 0) break;
        }
        if (code === options[best]) {
          shifts[best * 2] = ends[size * 8 + best * 2];
          shifts[best * 2 + 1] = ends[size * 8 + best * 2 + 1];
        }
      }
      ids[leg] = code;
      ids[8 + 2 * leg] = shifts[2 * best];
      ids[9 + 2 * leg] = shifts[2 * best + 1];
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
    bodies.push({ row, key, pw, x: Math.round(x), y: Math.round(y), length: shape[0], count: shape[1],
      walkers: shape[2], radius: shape[3] ?? 0 });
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
  if (!input.saved) linkRockWalls(bodies, input);
  if (input.scenes?.length) linkRooms(bodies, input.scenes);
  const native = input.layers.length ? nativePoses(input, bodies, kernel) : undefined;
  const choose = input.saved ? readLukkiPoses(input.saved, input.worldSize) :
    !native && input.layers.length ? terrain(input) : undefined;
  for (let i = 0; i < bodies.length; i++) {
    const body = bodies[i];
    const ids = native ?? choose?.(body);
    const offset = native ? i * 24 : 0;
    if (!ids || ids[offset] === 255) continue;
    const names = frames[body.key];
    const keys: MarkerLayers = new Array<string>(body.count + 2);
    keys[0] = body.key;
    for (let j = 0; j < body.count; j++) keys[j + 1] = names[ids[offset + j]];
    keys[body.count + 1] = names[size];
    const shifts = new Int8Array(body.count * 2);
    for (let j = 0; j < shifts.length; j++) shifts[j] = ids[offset + 8 + j];
    if (shifts.some(Boolean)) keys.legOffsets = shifts;
    if (body.rooms) visibleLegs(body, keys, atlas);
    else if (input.saved && ids.length > 24) keys.visibleRects = Uint8Array.from(ids.slice(24));
    if (Array.isArray(data)) data[body.row].spriteKey = keys;
    else data.references[body.row + 4] = data.sprites.push(keys) - 1;
  }
  return bodies.length;
}
