import type { AtlasEntry, MarkerItem, MarkerLayers } from './marker-projection';
import type { PackedMarkers } from './marker-records';
import type { StaticTerrainMask } from './static-terrain-mask';
import type { TrapInput } from './trap-input';
import { loadTrapArchive, type TrapArchive as Archive } from './trap-archive';
import { trapCoverage, trapLattice } from './trap-coverage';
import { batchTrapMounts, type TrapStamp } from './trap-batch';
import { worldKernel } from './world-kernel';
import { sceneBands } from './scene-bands';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { engineBiomeForColor, computeMaterialNoiseDensity, selectComponentForCell } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';

type Atlas = Record<string, AtlasEntry>;
const mod = (x: number, size: number) => (x % size + size) % size;
const side = 20;

function roomGrid(rooms: StaticTerrainMask[]) {
  const index = new Map<number, StaticTerrainMask[]>();
  for (const room of rooms) {
    for (let i = (room.x - side) >> 9; i <= (room.x + room.width) >> 9; i++)
      for (let j = (room.y - side) >> 9; j <= (room.y + room.height) >> 9; j++) {
        const key = i * 1024 + j;
        const list = index.get(key);
        if (list) list.push(room); else index.set(key, [room]);
      }
  }
  return index;
}

function roomAir(rooms: StaticTerrainMask[], x: number, y: number) {
  for (let i = rooms.length - 1; i >= 0; i--) {
    const m = rooms[i], u = x - m.x, v = y - m.y;
    if (u < 0 || v < 0 || u >= m.width || v >= m.height) continue;
    const p = v * m.width + u, bit = 1 << (p & 7);
    if (m.bits[p >> 3] & bit) return false;
    if (m.airBits && m.airBits[p >> 3] & bit) return true;
  }
}

type Job = TrapStamp & { key: string; row: number; stencil: number[]; saved?: Uint8Array };
type Positions = Pick<PackedMarkers, 'coordinates' | 'references' | 'sprites' | 'patches'>;
export { loadTrapArchive };

/** A direct scan already owns all creature positions by the time terrain is
 * transferred. Calculate the Wang placements while the room masks load.
 * Keep the result local until the complete inventory is validated. */
export function prepareTrapMounts(grid: TrapInput['grid'], atlas: Atlas, data: Positions | MarkerItem[],
  rows?: number[], engine = worldKernel(), archives?: (Archive | undefined)[]) {
  const read = grid && trapLattice(grid);
  const templates = new Map<AtlasEntry, { mask: Uint8Array; stencil: number[] }>();
  const jobs: Job[] = [];
  function collect(row: number, key: string, face: AtlasEntry, biome: string, x: number, y: number) {
    const left = x - face.ox!, top = y - face.oy!;
    let saved: Uint8Array | undefined;
    if (archives) {
      for (const read of archives) if ((saved = read?.(x, y))) break;
      if (!saved) return;
    }
    let template = templates.get(face);
    if (!template) {
      const mask = Uint8Array.from(atob(face.trap![0] as string), c => c.charCodeAt(0));
      const stencil: number[] = [];
      for (let i = 0; i < side * side; i++) if (mask[i >> 3] & (1 << (i & 7))) stencil.push(i);
      templates.set(face, template = { mask, stencil });
    }
    jobs.push({ key, row, left, top, biome, saved, ...template, accent: Number(face.trap![1]) });
  }
  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) {
      const item: MarkerItem = data[i], key = item.spriteKey;
      if (typeof key !== 'string' || !atlas[key]?.trap) continue;
      collect(i, key, atlas[key], item.poi.biome!, Math.round(item.osdX), Math.round(item.osdY));
    }
  } else {
    const { references, coordinates, sprites, patches } = data;
    const visit = (i: number) => {
      const key = sprites[references[i+4]];
      if (typeof key !== 'string' || !atlas[key]?.trap) return;
      const biome = patches[references[i+5]]?.biome;
      if (typeof biome === 'string')
        collect(i, key, atlas[key], biome, Math.round(coordinates[i]), Math.round(coordinates[i+1]));
    };
    if (rows) for (const i of rows) visit(i);
    else for (let i = 0; i < references.length; i += 6) visit(i);
  }
  if (grid && read && !archives) {
    try { batchTrapMounts(grid, jobs, read, engine); }
    catch { /* Declined or interrupted Wasm calls use the reference path. */ }
  }
  return { jobs, read };
}

type Prepared = ReturnType<typeof prepareTrapMounts>;

// PixelSceneComponent fills only empty cells behind the mouth. Keep
// disjoint source rectangles in the packed marker, just like clipped limbs.
// Consecutive rows using the same material merge up to a texture wrap.
export async function placeTrapMounts(input: TrapInput, rooms: StaticTerrainMask[] | undefined, atlas: Atlas,
  data: PackedMarkers | MarkerItem[], rows?: number[], engine = worldKernel(), prepared?: Prepared) {
  const archives = input.archives ? input.archives.map(await loadTrapArchive()) : undefined;
  const { jobs, read } = prepared ?? prepareTrapMounts(input.grid, atlas, data, rows, engine, archives);
  const clear = trapCoverage(input.grid, read);
  const index = roomGrid(rooms ?? []);
  const textures: AtlasEntry[] = [];
  const brush = new Uint8Array(side * side);
  const previous = new Int32Array(side);
  const rects: number[] = [];
  function mount({ key, left, top, biome, saved, stencil, materials, accent }: Job) {
    const def = GENERATOR_CONFIG[biome];
    if (!def) return;
    const near = index.get((left >> 9) * 1024 + (top >> 9));
    // A room may paint or erase cells even on an otherwise uniform wall.
    if (materials && near?.some(m => m.x < left + side && m.y < top + side &&
      m.x + m.width > left && m.y + m.height > top)) materials = undefined;
    if (!materials) {
      brush.fill(0);
      let any = false;
      for (const i of stencil) {
        const u = left + i % side, v = top + Math.floor(i / side);
        const air = saved ? saved[i >> 3] & (1 << (i & 7)) : (near && roomAir(near, u, v)) ?? clear(u, v, biome);
        if (air) { brush[i] = 1; any = true; }
      }
      if (!any) return;
    }
    const bands = materials ?? sceneBands(biome, left, top, side, side, brush, engine);
    const fallback = bands ? null : engineBiomeForColor(def.color);
    previous.fill(-1);
    rects.length = 0;
    let last = -1;
    for (const i of stencil) {
      if (materials ? !materials[i] : !brush[i]) continue;
      const dx = i % side, dy = Math.floor(i / side), u = left + dx, v = top + dy;
      const id = i === accent ? 512 : bands ? bands[i]
        : selectComponentForCell(fallback, u, v, computeMaterialNoiseDensity(u, v, 1));
      if (id <= 0 || id > 512) continue;
      const tex = textures[id] ??= atlas['mount:' + id];
      if (!tex) continue;
      const sx = tex.x + mod(u, tex.w), sy = tex.y + mod(v, tex.h);
      const j = rects.length - 6;
      if (j >= 0 && i === last + 1 && dx && rects[j + 1] === sy && rects[j] + rects[j+4] === sx) rects[j+4]++;
      else rects.push(sx, sy, dx, dy, 1, 1);
      last = i;
    }
    if (!rects.length) return;
    let n = 0;
    for (let i = 0; i < rects.length; i += 6) {
      const dx = rects[i+2], p = previous[dx];
      if (p >= 0 && rects[p] === rects[i] && rects[p+1] + rects[p+5] === rects[i+1] &&
          rects[p+3] + rects[p+5] === rects[i+3] && rects[p+4] === rects[i+4]) rects[p+5]++;
      else {
        previous[dx] = n;
        if (i !== n) for (let j = 0; j < 6; j++) rects[n+j] = rects[i+j];
        n += 6;
      }
    }
    rects.length = n;
    const layers: MarkerLayers = [key];
    layers.mount = Uint16Array.from(rects);
    return layers;
  }
  // Preserve the exact draw order and sprite references across biome groups.
  for (const job of jobs) {
    const layers = mount(job);
    if (!layers) continue;
    if (Array.isArray(data)) data[job.row].spriteKey = layers;
    else data.references[job.row + 4] = data.sprites.push(layers) - 1;
  }
}
