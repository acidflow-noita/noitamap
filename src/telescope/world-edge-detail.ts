import { createPixelTerrainOwnership } from './mountain-terrain-ownership';
import type { GenerationResult } from './telescope-adapter';
import { WORLD_HEIGHT, WORLD_TOP, type VerticalPlane } from './terrain-policy';
import { prepareTerrainPlane, planeAtWorldY } from './terrain-planes';
import { createStaticTerrainMask, type StaticTerrainMask } from './static-terrain-mask';
import { SCENE_UNTOUCHED } from './scene-material-grid';
import { paintWorldSceneEdges, type SceneEdgeWorld } from './scene-material-edges';
import { EDGE_DECAL_HALO } from 'noita-telescope-full-pixels/edge_decals.js';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { createMountainTerrainBorders } from './mountain-terrain-border';

type Bounds = { left: number; top: number; right: number; bottom: number };
const size = 128;

/** The fast viewer draws at display resolution. Resolve the shared native
 * edge pass only where a world pixel is visible. Bare baked DZIs already
 * contain the result and never create this layer. */
export function createWorldEdgeDetail(result: GenerationResult, load: () => Promise<SceneEdgeWorld>,
  masks: () => Promise<StaticTerrainMask[]>, redraw: () => void) {
  const bounds = { left: (Math.min(...result.parallelWorlds) * result.worldSize - result.worldCenter) * 512,
    right: ((Math.max(...result.parallelWorlds) + 1) * result.worldSize - result.worldCenter) * 512,
    top: WORLD_TOP - WORLD_HEIGHT, bottom: WORLD_TOP + 2 * WORLD_HEIGHT };
  let disposed = false, visible: Bounds | undefined;
  let cacheLimit = 512;
  let protectedArt: Promise<ReturnType<typeof createStaticTerrainMask>> | undefined;
  const protect = () => protectedArt ??= masks().then(createStaticTerrainMask);
  const planes = new Map<VerticalPlane, Promise<ReturnType<typeof createPixelTerrainOwnership>>>();
  const main = createPixelTerrainOwnership(result.tileLayers, result.biomeData.pixels, result.biomeData.pixels,
    GENERATOR_CONFIG, result.worldSize, result.biomeData.ngPlusWallCells);
  planes.set(0, Promise.resolve(main));
  const borders = createMountainTerrainBorders(main, result.parallelWorlds, load, protect, redraw);
  const cached = new Map<string, ImageBitmap | null>();
  type Request = { promise: Promise<ImageBitmap | null>; callers: Set<() => boolean>; retired: boolean };
  const pending = new Map<string, Request>();
  let queue = Promise.resolve();
  async function render(x: number, y: number, wanted: () => boolean) {
    const plane = planeAtWorldY(y);
    if (plane === null || !wanted()) return null;
    if (!planes.has(plane)) planes.set(plane, prepareTerrainPlane(result, plane).then(gen =>
      createPixelTerrainOwnership(gen.tileLayers, result.biomeData.pixels, gen.biomeData.pixels, GENERATOR_CONFIG,
        result.worldSize, result.biomeData.ngPlusWallCells, plane)));
    const [field, owner, mask] = await Promise.all([load(), planes.get(plane)!, protect()]);
    const pad = EDGE_DECAL_HALO;
    const scenes = await field.nearby!(x - pad, y - pad, size + 2 * pad, size + 2 * pad, []);
    const localY = y - plane * WORLD_HEIGHT;
    const cx = Math.floor((x + owner.width * 256) / 512);
    const cy = Math.floor((localY - WORLD_TOP) / 512);
    const cell = cy * owner.width + (cx % owner.width + owner.width) % owner.width;
    const coarse = owner.owners[cell], owned = coarse >= 0, stub = owner.mountainStubs?.has(cell);
    if ((!owned && !stub && !scenes.length) || !wanted()) return null;
    const fieldForTile = { ...field, nearby: undefined, current: () => field.current() && wanted() };
    const image = new ImageData(size, size);
    await paintWorldSceneEdges(image.data, size, 0, x, y, size, size, fieldForTile, scenes, i => {
      if (owned && coarse !== owner.waterShore) return true;
      const wx = x + i % size, wy = y + Math.floor(i / size);
      if ((owned || stub) && owner.at(wx, wy - plane * WORLD_HEIGHT) >= 0) return true;
      return scenes.some(s => {
        const dx = wx - s.x, dy = wy - s.y;
        const clip = s.clip;
        return (!clip || (wx >= clip.x && wy >= clip.y && wx < clip.x + clip.width && wy < clip.y + clip.height)) &&
          dx >= 0 && dx < s.width && dy >= 0 && dy < s.height && s.grid[dy * s.width + dx] !== SCENE_UNTOUCHED;
      });
    });
    if (!wanted()) return null;
    mask.clear(image.data, x, y, size, size, true);
    mask.clear(image.data, x, y, size, size);
    for (let i = 3; i < image.data.length; i += 4) if (image.data[i]) return createImageBitmap(image);
    return null;
  }
  function remember(key: string, bitmap: ImageBitmap | null) {
    cached.set(key, bitmap);
    while (cached.size > cacheLimit) {
      const oldest = cached.keys().next().value!;
      cached.get(oldest)?.close(); cached.delete(oldest);
    }
  }
  function get(x: number, y: number, wanted: () => boolean) {
    const key = x + ',' + y;
    if (cached.has(key)) {
      const bitmap = cached.get(key)!;
      cached.delete(key); cached.set(key, bitmap);
      return Promise.resolve(bitmap);
    }
    const existing = pending.get(key);
    if (existing && !existing.retired) { existing.callers.add(wanted); return existing.promise; }
    const request: Request = { callers: new Set([wanted]), retired: false, promise: undefined! };
    const active = () => {
      if (disposed || request.retired) return false;
      for (const caller of request.callers) if (caller()) return true;
      request.retired = true;
      return false;
    };
    const work = queue.then(async () => {
      if (!active()) return null;
      const bitmap = await render(x, y, active);
      if (!active()) { bitmap?.close(); return null; }
      remember(key, bitmap);
      return bitmap;
    }).finally(() => { if (pending.get(key) === request) pending.delete(key); });
    request.promise = work;
    pending.set(key, request);
    queue = work.then(() => {}, () => {});
    return work;
  }
  function tiles(area: Bounds) {
    const list = [];
    for (let y = Math.max(bounds.top, Math.floor(area.top / size) * size); y < Math.min(bounds.bottom, area.bottom); y += size)
      for (let x = Math.max(bounds.left, Math.floor(area.left / size) * size); x < Math.min(bounds.right, area.right); x += size)
        list.push({ x, y });
    return list;
  }
  return {
    bounds,
    borders,
    viewport(ctx: CanvasRenderingContext2D, area: Bounds, scale: number, ox: number, oy: number) {
      visible = scale >= 1 ? area : undefined;
      if (!visible || disposed) return true;
      const cx = (area.left + area.right - size) / 2, cy = (area.top + area.bottom - size) / 2;
      let closest: { x: number; y: number } | undefined, distance = Infinity;
      const onscreen = tiles(area);
      let complete = true;
      // A native-scale 4K frame can straddle more than 512 tiles. Evicting a
      // visible tile on every redraw would make a stationary view render forever.
      cacheLimit = Math.max(512, onscreen.length);
      for (const tile of onscreen) {
        const { x, y } = tile, key = x + ',' + y;
        if (cached.has(key)) {
          const bitmap = cached.get(key)!;
          cached.delete(key); cached.set(key, bitmap);
          if (bitmap) ctx.drawImage(bitmap, x - ox, y - oy);
        } else {
          complete = false;
          if (pending.has(key)) continue;
          const d = (x - cx) ** 2 + (y - cy) ** 2;
          if (d < distance) { closest = tile; distance = d; }
        }
      }
      if (!closest || pending.size >= 2) return complete;
      const { x, y } = closest;
      void get(x, y, () => !!visible && x < visible.right && x + size > visible.left &&
        y < visible.bottom && y + size > visible.top).then(() => { if (!disposed) redraw(); })
        .catch(error => {
          if (disposed) return;
          console.warn('[Terrain edges] Detail tile unavailable', error);
          remember(x + ',' + y, null);
          redraw();
        });
      return false;
    },
    async tile(ctx: CanvasRenderingContext2D, area: Bounds, ox: number, oy: number, wanted: () => boolean) {
      for (const { x, y } of tiles(area)) {
        if (disposed || !wanted()) return;
        const bitmap = await get(x, y, wanted);
        if (bitmap && !disposed && wanted()) ctx.drawImage(bitmap, x - ox, y - oy);
      }
    },
    dispose() {
      borders.dispose();
      disposed = true; visible = undefined;
      for (const bitmap of cached.values()) bitmap?.close();
      cached.clear();
    },
  };
}

export type WorldEdgeDetail = ReturnType<typeof createWorldEdgeDetail>;
