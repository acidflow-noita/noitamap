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
import { createGenerationCheckpoint } from './generation-task';

type Bounds = { left: number; top: number; right: number; bottom: number };
const size = 128;

type EdgePixels = { colors: Uint32Array; positions?: Uint16Array };

function storePixels(image: ImageData): EdgePixels | null {
  const rgba = new Uint32Array(image.data.buffer, image.data.byteOffset, size * size);
  let count = 0;
  for (let i = 0; i < rgba.length; i++) if (image.data[i * 4 + 3]) count++;
  if (!count) return null;
  if (count * 6 >= rgba.byteLength) return { colors: rgba };
  const positions = new Uint16Array(count), colors = new Uint32Array(count);
  let written = 0;
  for (let i = 0; i < rgba.length; i++) if (image.data[i * 4 + 3]) {
    positions[written] = i; colors[written++] = rgba[i];
  }
  return { positions, colors };
}

function edgeCanvas() {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(size, size);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  return canvas;
}

/** The fast viewer draws at display resolution. Resolve the shared native
 * edge pass in fixed world coordinates. One completed patch can be drawn at
 * any magnification. Bare baked DZIs already contain these pixels. */
export function createWorldEdgeDetail(result: GenerationResult, load: () => Promise<SceneEdgeWorld>,
  masks: () => Promise<StaticTerrainMask[]>, redraw: () => void) {
  const bounds = { left: (Math.min(...result.parallelWorlds) * result.worldSize - result.worldCenter) * 512,
    right: ((Math.max(...result.parallelWorlds) + 1) * result.worldSize - result.worldCenter) * 512,
    top: WORLD_TOP - WORLD_HEIGHT, bottom: WORLD_TOP + 2 * WORLD_HEIGHT };
  let disposed = false;
  let cacheLimit = 512;
  let protectedArt: Promise<ReturnType<typeof createStaticTerrainMask>> | undefined;
  const protect = () => protectedArt ??= masks().then(createStaticTerrainMask);
  const planes = new Map<VerticalPlane, Promise<ReturnType<typeof createPixelTerrainOwnership>>>();
  const main = createPixelTerrainOwnership(result.tileLayers, result.biomeData.pixels, result.biomeData.pixels,
    GENERATOR_CONFIG, result.worldSize, result.biomeData.ngPlusWallCells);
  planes.set(0, Promise.resolve(main));
  const borders = createMountainTerrainBorders(main, result.parallelWorlds, load, protect, redraw);
  // Keep sparse world pixels for the seed's lifetime. Only the decoded canvas
  // cache is evicted; returning never calls the material generator a second time.
  const cached = new Map<string, EdgePixels | null>();
  // Adjacent 128px patches share a 32px halo on both sides. Resolve each
  // native material block once instead of repeating the biome/noise solver.
  const materials = new Map<string, Int16Array>();
  const decoded = new Map<string, ReturnType<typeof edgeCanvas>>();
  const published = new Map<string, { x: number; y: number; pixels: EdgePixels }>();
  const overview = new Map<string, { x: number; y: number; canvas: ReturnType<typeof edgeCanvas> }>();
  const reduction = 8;
  function bitmap(key: string, pixels: EdgePixels) {
    let image = decoded.get(key);
    if (image) decoded.delete(key);
    else {
      image = edgeCanvas();
      const context = image.getContext('2d')! as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
      const data = context.createImageData(size, size), rgba = new Uint32Array(data.data.buffer);
      if (pixels.positions) {
        for (let i = 0; i < pixels.colors.length; i++) rgba[pixels.positions[i]] = pixels.colors[i];
      } else rgba.set(pixels.colors);
      context.putImageData(data, 0, 0);
    }
    decoded.set(key, image);
    if (decoded.size > cacheLimit) {
      const oldest = decoded.keys().next().value!, evicted = decoded.get(oldest)!;
      decoded.delete(oldest); evicted.width = evicted.height = 0;
    }
    return image;
  }
  function publish(x: number, y: number, pixels: EdgePixels) {
    const key = x + ',' + y;
    if (published.has(key)) return false;
    published.set(key, { x, y, pixels });
    const span = size * reduction, left = Math.floor(x / span) * span, top = Math.floor(y / span) * span;
    const group = left + ',' + top;
    let patch = overview.get(group);
    if (!patch) { patch = { x: left, y: top, canvas: edgeCanvas() }; overview.set(group, patch); }
    const context = patch.canvas.getContext('2d')! as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap(key, pixels), (x - left) / reduction, (y - top) / reduction, size / reduction, size / reduction);
    return true;
  }
  type Request = { promise: Promise<EdgePixels | null>; callers: Set<() => boolean>; retired: boolean };
  const pending = new Map<string, Request>();
  let queue = Promise.resolve();
  async function readMaterials(field: SceneEdgeWorld, cells: Int16Array, left: number, top: number,
    width: number, height: number, current: () => boolean) {
    const block = EDGE_DECAL_HALO, right = left + width, bottom = top + height;
    const checkpoint = createGenerationCheckpoint();
    for (let y = Math.floor(top / block) * block; y < bottom; y += block) {
      for (let x = Math.floor(left / block) * block; x < right; x += block) {
        if (!current()) return;
        const key = x + ',' + y;
        let data = materials.get(key);
        if (!data) {
          data = new Int16Array(block * block);
          for (let row = 0; row < block; row++)
            for (let col = 0; col < block; col++)
              data[row * block + col] = field.materialAt(x + col, y + row);
          materials.set(key, data);
          if (materials.size > 2048) materials.delete(materials.keys().next().value!);
        }
        const x0 = Math.max(left, x), x1 = Math.min(right, x + block);
        for (let row = Math.max(top, y); row < Math.min(bottom, y + block); row++) {
          const start = (row - y) * block + x0 - x;
          cells.set(data.subarray(start, start + x1 - x0), (row - top) * width + x0 - left);
        }
        const pause = checkpoint();
        if (pause) await pause;
      }
    }
  }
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
    const fieldForTile: SceneEdgeWorld = { ...field, nearby: undefined, current: () => field.current() && wanted(),
      readMaterials: (cells, left, top, width, height, current) => readMaterials(field, cells, left, top, width, height, current) };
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
    return storePixels(image);
  }
  function get(x: number, y: number, wanted: () => boolean) {
    const key = x + ',' + y;
    if (cached.has(key)) return Promise.resolve(cached.get(key)!);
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
      const pixels = await render(x, y, active);
      if (active()) cached.set(key, pixels);
      return pixels;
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
  // Complete a geographic area once. Zooms inside it share the same native
  // patches. A whole-world overview must never enqueue billions of pixels.
  let preparation: { area: Bounds; done: Promise<void> } | undefined;
  let complete: Bounds | undefined, failed: Bounds | undefined;
  const nothingPending = Promise.resolve();
  let navigation = false;
  const contains = (outer: Bounds | undefined, inner: Bounds) => !!outer && inner.left >= outer.left
    && inner.top >= outer.top && inner.right <= outer.right && inner.bottom <= outer.bottom;
  function regionFor(area: Bounds, displayWidth: number, displayHeight: number) {
    const left = Math.max(bounds.left, Math.floor(area.left / size) * size);
    const top = Math.max(bounds.top, Math.floor(area.top / size) * size);
    const right = Math.min(bounds.right, Math.ceil(area.right / size) * size);
    const bottom = Math.min(bounds.bottom, Math.ceil(area.bottom / size) * size);
    const count = (right - left) * (bottom - top) / (size * size);
    const limit = Math.max(512, (Math.ceil(displayWidth / size) + 1) * (Math.ceil(displayHeight / size) + 1));
    if (left >= right || top >= bottom || count > limit) return;
    cacheLimit = Math.max(cacheLimit, limit);
    return { left, top, right, bottom };
  }
  function prepare(area: Bounds, displayWidth: number, displayHeight: number, currentSeed = () => true): Promise<void> {
    const region = regionFor(area, displayWidth, displayHeight);
    if (disposed || !region || contains(complete, region)) { preparation = undefined; return nothingPending; }
    if (preparation && contains(preparation.area, region)) return preparation.done;
    const ready = tiles(region);
    const wanted = () => !disposed && currentSeed() && preparation?.area === region;
    let added = false;
    const done = Promise.resolve().then(async () => {
      const checkpoint = createGenerationCheckpoint();
      for (const { x, y } of ready) {
        if (!wanted()) return;
        const key = x + ',' + y;
        if (!cached.has(key)) await get(x, y, wanted);
        // Even inexpensive individual patches can fill a whole event-loop
        // turn when the viewport spans hundreds of them.
        const pause = checkpoint();
        if (pause) await pause;
      }
      if (!wanted()) return;
      for (const { x, y } of ready) {
        const pixels = cached.get(x + ',' + y);
        if (pixels && publish(x, y, pixels)) added = true;
      }
      complete = region;
      if (added) redraw();
    }).catch(error => {
      if (wanted()) { preparation = undefined; failed = region; }
      throw error;
    });
    preparation = { area: region, done };
    return done;
  }
  return {
    bounds,
    borders,
    prepare,
    setNavigation(enabled: boolean) {
      navigation = enabled;
      if (!enabled) preparation = undefined;
    },
    ready(area: Bounds, width: number, height: number) {
      const region = regionFor(area, width, height);
      if (disposed || !region || contains(complete, region) || contains(failed, region)) return true;
      for (let y = region.top; y < region.bottom; y += size) for (let x = region.left; x < region.right; x += size) {
        const key = x + ',' + y;
        if (!published.has(key) && cached.get(key) !== null) return false;
      }
      return true;
    },
    viewport(ctx: CanvasRenderingContext2D, area: Bounds, scale: number, ox: number, oy: number) {
      if (disposed) return;
      if (!navigation) void prepare(area, ctx.canvas.width, ctx.canvas.height)
        .catch(error => { if (!disposed) console.warn('[Terrain edges] Detail unavailable', error); });
      ctx.save();
      ctx.imageSmoothingEnabled = scale < 1;
      if (scale <= 1 / reduction) {
        const span = size * reduction;
        for (const { x, y, canvas } of overview.values()) {
          if (x < area.right && x + span > area.left && y < area.bottom && y + span > area.top)
            ctx.drawImage(canvas, x - ox, y - oy, span, span);
        }
      } else {
        for (const [key, { x, y, pixels }] of published) {
          if (x < area.right && x + size > area.left && y < area.bottom && y + size > area.top)
            ctx.drawImage(bitmap(key, pixels), x - ox, y - oy);
        }
      }
      ctx.restore();
    },
    async tile(ctx: CanvasRenderingContext2D, area: Bounds, ox: number, oy: number, wanted: () => boolean) {
      for (const { x, y } of tiles(area)) {
        if (disposed || !wanted()) return;
        const pixels = await get(x, y, wanted);
        if (pixels && !disposed && wanted()) {
          publish(x, y, pixels);
          ctx.drawImage(bitmap(x + ',' + y, pixels), x - ox, y - oy);
        }
      }
    },
    dispose() {
      borders.dispose();
      disposed = true; preparation = undefined; published.clear();
      for (const canvas of decoded.values()) canvas.width = canvas.height = 0;
      for (const { canvas } of overview.values()) canvas.width = canvas.height = 0;
      cached.clear(); materials.clear(); decoded.clear(); overview.clear();
    },
  };
}

export type WorldEdgeDetail = ReturnType<typeof createWorldEdgeDetail>;
