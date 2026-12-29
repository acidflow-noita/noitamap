import Flatbush from 'flatbush';
import { EDGE_DECAL_HALO } from 'noita-telescope-full-pixels/edge_decals.js';
import { powderKinds } from '../liquids/simulation/powder';
import { FIXED_BOUNDARY } from '../liquids/simulation/boundary';
import { solve } from '../liquids/simulation/solver';
import type { cacheMaterialAt } from './material-cache';
import movement from './material-movement.json';
import { sceneMaterialAt, SCENE_UNTOUCHED } from './scene-material-grid';
import { WORLD_HEIGHT, WORLD_TOP } from './terrain-metadata';
import type { TerrainSceneData } from './terrain-scenes';

type Box = { x: number; y: number; width: number; height: number };
type Lattice = { GW: number; mat: Uint16Array };
type Area = Box & { blocks: number[] };
const BLOCK = 32;
const kind = new Uint8Array(FIXED_BOUNDARY + 1);
kind.set(powderKinds(movement));
kind[FIXED_BOUNDARY] = 2;
const air = kind.indexOf(1);

// Use the 10px Wang grid only to locate deposits. All movement and support
// decisions use exact, full-resolution materials. Join the padded blocks
// before rendering any DZI leaves, independent of tile and worker order.
function powderAreas({ GW, mat }: Lattice, worldWidth: number) {
  const cols = worldWidth / BLOCK, rows = WORLD_HEIGHT / BLOCK;
  const active = new Uint8Array(cols * rows);
  for (let i = 0; i < mat.length; i++) {
    if (kind[mat[i]] !== 3) continue;
    const x = Math.floor(i % GW * 10 / BLOCK), y = Math.floor(Math.floor(i / GW) * 10 / BLOCK);
    // A free fall can reach the next ledge long before the sides move.
    // Leave one block on both sides and above, four blocks below.
    for (let j = Math.max(0, y - 1); j <= Math.min(rows - 1, y + 4); j++)
      active.fill(1, j * cols + Math.max(0, x - 1), j * cols + Math.min(cols, x + 2));
  }
  const areas: Area[] = [];
  for (let i = 0; i < active.length; i++) {
    if (!active[i]) continue;
    const blocks = [i];
    active[i] = 0;
    let x0 = cols, x1 = 0, y0 = rows, y1 = 0;
    for (const at of blocks) {
      const x = at % cols, y = Math.floor(at / cols);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x);
      y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (const n of [at - cols, at + cols, at - 1, at + 1]) {
        if (!active[n] || Math.abs(n % cols - x) > 1) continue;
        active[n] = 0;
        blocks.push(n);
      }
    }
    const width = (x1 - x0 + 1) * BLOCK, height = (y1 - y0 + 1) * BLOCK;
    if ((width + 2) * (height + 2) <= 3_000_000)
      areas.push({ x: x0 * BLOCK - worldWidth / 2, y: y0 * BLOCK + WORLD_TOP, width, height, blocks });
  }
  return areas;
}

function spatialIndex<T extends Box>(items: T[]) {
  if (!items.length) return;
  const index = new Flatbush(items.length);
  for (const b of items) index.add(b.x, b.y, b.x + b.width, b.y + b.height);
  index.finish();
  return index;
}

/** Regular offline CPU bakes only. Keep scene pixels and FORCE AIR out of
 * both the movable cells and their destinations. A clipped or unsupported
 * deposit is rejected as a whole by the same kernel used for desktop maps. */
export function bakedPowders(raw: ReturnType<typeof cacheMaterialAt>, lattice: Lattice,
  worldWidth: number, roofs: (Uint8Array | undefined)[], data?: TerrainSceneData) {
  const areas = powderAreas(lattice, worldWidth), regions = spatialIndex(areas);
  const masks = data?.staticMasks ?? [], scenes = data?.scenes ?? [];
  const maskIndex = spatialIndex(masks), sceneIndex = spatialIndex(scenes);
  const cached = new Map<string, Uint32Array>();
  let patch: Uint16Array | undefined;
  let left = 0, top = 0, right = 0, bottom = 0, stride = 0;

  async function resolveArea(area: Area, dx: number, owned: (x: number, y: number) => boolean) {
    const { y, width, height } = area, x = area.x + dx;
    const cells = new Uint16Array(width * height);
    const row = new Int16Array(BLOCK);
    // Bounding boxes can overlap, their block sets cannot. Zero around an
    // irregular edge prevents two separate solves from moving the same cell.
    for (const block of area.blocks) {
      const bx = block % (worldWidth / BLOCK) * BLOCK - worldWidth / 2 + dx;
      const by = Math.floor(block / (worldWidth / BLOCK)) * BLOCK + WORLD_TOP;
      for (let j = by; j < by + BLOCK; j++) {
        raw.writeRow(bx, j, row, 0, BLOCK);
        const start = (j - y) * width + bx - x;
        for (let i = 0; i < BLOCK; i++) {
          if (row[i] >= 0 && owned(bx + i, j)) cells[start + i] = row[i] + 1;
        }
      }
    }
    function protect(b: Box, boundary: (p: number) => number | undefined) {
      for (let j = Math.max(b.y, y); j < Math.min(b.y + b.height, y + height); j++)
        for (let i = Math.max(b.x, x); i < Math.min(b.x + b.width, x + width); i++) {
          const support = boundary((j - b.y) * b.width + i - b.x);
          if (support === undefined) continue;
          const at = (j - y) * width + i - x;
          // Overlapping masks, previously unknown terrain and FORCE AIR stay protected.
          cells[at] = cells[at] && cells[at] !== FIXED_BOUNDARY ? support : 0;
        }
    }
    for (const id of maskIndex?.search(x, y, x + width, y + height) ?? []) {
      const m = masks[id];
      protect(m, p => {
        const bit = 1 << (p & 7);
        if ((m.airBits?.[p >> 3] ?? 0) & bit) return 0;
        if (m.bits[p >> 3] & bit) return roofs[id]?.[p] ? FIXED_BOUNDARY : 0;
      });
    }
    for (const id of sceneIndex?.search(x, y, x + width, y + height) ?? []) {
      const s = scenes[id], source = data?.sources[s.key];
      if (!source || s.width !== source.width || s.height !== source.height) protect(s, () => 0);
      else {
        const material = sceneMaterialAt(s, source);
        protect(s, p => material(p) === SCENE_UNTOUCHED ? undefined : 0);
      }
    }
    const bounds = { x, y, width, height };
    const edits = await solve(cells, bounds, bounds, kind, air);
    if (edits) return edits;
    // Over-budget bodies stay untouched. A missing or broken kernel must
    // fail the bake instead of publishing a mix of solved and raw tiles.
    const probe = { x: 0, y: 0, width: 1, height: 1 };
    if (!await solve(Uint16Array.of(air), probe, probe, kind, air))
      throw new Error('Powder solver unavailable during the CPU bake');
    return new Uint32Array();
  }

  async function prepare(x: number, y: number, width: number, height: number,
    owned: (x: number, y: number) => boolean) {
    patch = undefined;
    left = x - EDGE_DECAL_HALO; right = x + width + EDGE_DECAL_HALO;
    top = y - EDGE_DECAL_HALO; bottom = y + height + EDGE_DECAL_HALO;
    stride = right - left;
    const first = Math.floor(left / worldWidth + .5), last = Math.floor((right - 1) / worldWidth + .5);
    for (let pw = first; pw <= last; pw++) {
      const dx = pw * worldWidth;
      for (const id of regions?.search(left - dx, top, right - dx, bottom) ?? []) {
        const area = areas[id], key = pw + ':' + id;
        let edits = cached.get(key);
        if (!edits) {
          if (!area.blocks.some(block => {
            const bx = block % (worldWidth / BLOCK) * BLOCK - worldWidth / 2 + dx;
            const by = Math.floor(block / (worldWidth / BLOCK)) * BLOCK + WORLD_TOP;
            return bx < right && bx + BLOCK > left && by < bottom && by + BLOCK > top;
          })) continue;
          edits = await resolveArea(area, dx, owned);
          cached.set(key, edits);
          if (cached.size > 12) cached.delete(cached.keys().next().value!);
        }
        for (const word of edits) {
          const p = word & 0x3fffff;
          const wx = area.x + dx + p % area.width, wy = area.y + Math.floor(p / area.width);
          if (wx < left || wx >= right || wy < top || wy >= bottom) continue;
          patch ??= new Uint16Array(stride * (bottom - top));
          patch[(wy - top) * stride + wx - left] = word >>> 22;
        }
      }
    }
  }

  return {
    prepare,
    stats: raw.stats,
    materialAt(x: number, y: number) {
      if (patch && x >= left && x < right && y >= top && y < bottom) {
        const code = patch[(y - top) * stride + x - left];
        if (code) return code - 1;
      }
      return raw.materialAt(x, y);
    },
    writeRow(x: number, y: number, out: Int16Array, offset: number, length: number) {
      raw.writeRow(x, y, out, offset, length);
      if (!patch || y < top || y >= bottom) return;
      const start = (y - top) * stride + x - left;
      for (let i = Math.max(0, left - x); i < Math.min(length, right - x); i++) {
        const code = patch[start + i];
        if (code) out[offset + i] = code - 1;
      }
    },
  };
}
