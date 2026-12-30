import { createPixelTerrainOwnership } from './mountain-terrain-ownership';
import type { GenerationResult } from './telescope-adapter';
import { WORLD_HEIGHT, WORLD_TOP, type VerticalPlane } from './terrain-metadata';
import { prepareTerrainPlane, planeAtWorldY } from './terrain-planes';
import { createStaticTerrainMask, type StaticTerrainMask } from './static-terrain-mask';
import { SCENE_UNTOUCHED } from './scene-material-grid';
import { paintWorldSceneEdges, type SceneEdgeWorld } from './scene-material-edges';
import { EDGE_DECAL_HALO } from 'noita-telescope-full-pixels/edge_decals.js';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { createMountainTerrainBorders } from './mountain-terrain-border';
import { createEdgeMaterialReader, edgeLatticeWindow } from './native-edge-patch';
import { sharedCpuTerrainPool } from './cpu-terrain-client';
import { serializeTileLayer } from './tile-layer-cache';
import type { TerrainWorkerContext } from './terrain-worker-pool';
import { edgeDetailWeight, edgePatchRegion, edgeSize as size, nativeAreaBudget, takeEdgePatches,
  type EdgeBounds as Bounds, type EdgePixels } from './edge-patch-cache';
import { readWorldParts, saveWorldParts } from './prepared-world-cache';
import { createGenerationCheckpoint } from './generation-task';
import { touchTerrainBudget } from './terrain-frame-cache';
import type { MaskBounds } from '../liquids/mask-index';
import { changedMaterialCells } from '../liquids/simulation/pages';

function validEdgePixels(value: EdgePixels | null) {
  if (value === null) return true;
  if (!(value?.colors instanceof Uint32Array)) return false;
  if (value.positions === undefined) return value.colors.length === size * size;
  return value.positions instanceof Uint16Array && value.colors.length > 0 &&
    value.colors.length === value.positions.length && value.colors.length <= size * size;
}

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
  masks: () => Promise<StaticTerrainMask[]>, redraw: () => void, partPrefix?: string, openingOwner?: object,
  newWorld = false, edgeBudget?: number) {
  const bounds = { left: (Math.min(...result.parallelWorlds) * result.worldSize - result.worldCenter) * 512,
    right: ((Math.max(...result.parallelWorlds) + 1) * result.worldSize - result.worldCenter) * 512,
    top: WORLD_TOP - WORLD_HEIGHT, bottom: WORLD_TOP + 2 * WORLD_HEIGHT };
  let disposed = false;
  const warmNeighbors = !touchTerrainBudget();
  // Keep every drawn patch, but retain only 6 MiB of decoded edges on a
  // phone after leaving the area. Sparse source pixels stay reusable.
  const minimumCache = warmNeighbors ? nativeAreaBudget / (size * size) : 24;
  let cacheLimit = minimumCache;
  let protectedArt: Promise<ReturnType<typeof createStaticTerrainMask>> | undefined;
  const protect = () => protectedArt ??= masks().then(createStaticTerrainMask);
  const planes = new Map<VerticalPlane, Promise<ReturnType<typeof createPixelTerrainOwnership>>>();
  const main = createPixelTerrainOwnership(result.tileLayers, result.biomeData.pixels, result.biomeData.pixels,
    GENERATOR_CONFIG, result.worldSize, result.biomeData.ngPlusWallCells);
  planes.set(0, Promise.resolve(main));
  // Keep sparse world pixels for the seed's lifetime. Only the decoded canvas
  // cache is evicted; returning never calls the material generator a second time.
  const cached = new Map<string, EdgePixels | null>();
  const pool = typeof Worker === 'undefined' ? undefined : sharedCpuTerrainPool(edgeBudget);
  const lanes = edgeBudget ?? pool?.limit ?? 1;
  const inlineEdges = newWorld && edgeBudget !== undefined;
  const lifetime = new AbortController();
  let workerContext: TerrainWorkerContext | undefined, workerFailed = false;
  let fallbackReader: ReturnType<typeof createEdgeMaterialReader> | undefined;
  let fallbackQueue = Promise.resolve();
  function context(field: SceneEdgeWorld) {
    return workerContext ??= pool!.context({ kind: 'world-edges', seed: field.seed, worldSize: field.worldSize,
      pixels: field.biomeData.pixels, covered: field.lattice?.chunkCovered,
      inlineEdges: inlineEdges && !!field.lattice,
      layers: field.lattice ? undefined : result.tileLayers.map(serializeTileLayer) });
  }
  const borders = createMountainTerrainBorders(main, result.parallelWorlds, load, protect, redraw,
    async (field, x, y, cells) => {
      if (!pool || !field.lattice || workerFailed || disposed) return;
      try {
        const window = edgeLatticeWindow(field.lattice, field.worldSize, x, y, 512, 512);
        const request = { x, y, width: 512, height: 512, window, border: cells };
        const { materials } = await pool.render(context(field), request, lifetime.signal, () => 0);
        if (materials instanceof Int32Array && materials.length === cells.length) return materials;
      } catch { /* Retain the local sampler if the worker is unavailable. */ }
    }, result.worldCacheKey && partPrefix ? {
      world: result.worldCacheKey, prefix: 'mountain-v1/' + partPrefix, restore: !newWorld,
    } : undefined);
  let warmed = false;
  function warm() {
    if (disposed || warmed || !pool || !result.worldCacheKey) return;
    warmed = true;
    const prepare = async () => {
      if (disposed) return;
      const field = await load();
      if (disposed || !field.current() || workerContext) return;
      const slot = context(field);
      await Promise.all(Array.from({ length: lanes }, () => pool.ready(slot, lifetime.signal, 1000)));
    };
    const idle = () => { void prepare().catch(() => {}); };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(idle, { timeout: 500 });
    else setTimeout(idle, 0);
  }
  const decoded = new Map<string, ReturnType<typeof edgeCanvas>>();
  type Patch = { x: number; y: number; pixels: EdgePixels };
  const published = new Map<string, Patch>();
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
    trimBitmaps();
    return image;
  }
  function trimBitmaps() {
    while (decoded.size > cacheLimit) {
      const oldest = decoded.keys().next().value!, evicted = decoded.get(oldest)!;
      decoded.delete(oldest); evicted.width = evicted.height = 0;
    }
  }
  // The immutable edge cache describes spawn materials. A loose material can
  // move while its old edge stamp remains in the foreground. Cut only those
  // changed cells, keeping the original pixels for the next window or seed.
  type Changes = ReturnType<typeof changedMaterialCells>;
  let edits: readonly Changes[] = [];
  const clipped = new Set<string>();
  function displayPixels(key: string, x: number, y: number, source: EdgePixels, previous = source) {
    if (!edits.length) return source;
    const near = edits.filter(({ area }) => x < area.right && y < area.bottom &&
      x + size > area.left && y + size > area.top);
    if (!near.length) return source;
    const { positions, colors } = source;
    let copy: Uint32Array | undefined, cut = false;
    for (let i = 0; i < colors.length; i++) {
      if (!colors[i]) continue;
      const p = positions ? positions[i] : i;
      const wx = x + p % size, wy = y + Math.floor(p / size);
      let hidden = false;
      for (let j = 0; j < near.length && !hidden; j++) hidden = near[j].changed(wx, wy);
      if (hidden) cut = true;
      const color = hidden ? 0 : colors[i];
      if (previous.colors[i] !== color) (copy ??= previous.colors.slice())[i] = color;
    }
    if (!cut) return source;
    clipped.add(key);
    return copy ? { positions, colors: copy } : previous;
  }
  function publish(x: number, y: number, pixels: EdgePixels) {
    const key = x + ',' + y;
    if (published.has(key)) return false;
    const part = { x, y, pixels: displayPixels(key, x, y, pixels) };
    published.set(key, part);
    paintOverview(key, part);
    return true;
  }
  function paintOverview(key: string, { x, y, pixels }: Patch) {
    const span = size * reduction, left = Math.floor(x / span) * span, top = Math.floor(y / span) * span;
    const group = left + ',' + top;
    let patch = overview.get(group);
    if (!patch) { patch = { x: left, y: top, canvas: edgeCanvas() }; overview.set(group, patch); }
    const context = patch.canvas.getContext('2d')! as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    const dx = (x - left) / reduction, dy = (y - top) / reduction;
    context.clearRect(dx, dy, size / reduction, size / reduction);
    context.drawImage(bitmap(key, pixels), dx, dy, size / reduction, size / reduction);
  }
  function setMaterialPreview(view: MaskBounds, pages?: Uint16Array) {
    setChanges(pages?.length ? [changedMaterialCells(view, pages)] : []);
  }
  function setEntranceMasks(masks: StaticTerrainMask[]) {
    // Clear old snow decals at both zoom levels, including cached patches
    // and patches outside the opening camera that arrive after navigation.
    setChanges(masks.map(({ x, y, width, height, airBits }) => ({
      area: { left: x, top: y, right: x + width, bottom: y + height },
      changed(wx, wy) {
        const col = wx - x, row = wy - y;
        if (!airBits || col < 0 || col >= width || row < 0 || row >= height) return false;
        const bit = row * width + col;
        return !!(airBits[bit >> 3] & (1 << (bit & 7)));
      },
    })));
  }
  function setChanges(changes: Changes[]) {
    if (disposed) return;
    edits = changes;
    // Visit only the previous cutouts and published patches in the new solve.
    // New patches arriving later take the same path through publish().
    const touched = new Set(clipped);
    clipped.clear();
    for (const { area } of edits) drawVisible(published, size, area, (_, key) => touched.add(key));
    for (const key of touched) {
      const part = published.get(key)!;
      const pixels = displayPixels(key, part.x, part.y, cached.get(key)!, part.pixels);
      if (part.pixels === pixels) continue;
      part.pixels = pixels;
      const image = decoded.get(key);
      if (image) { decoded.delete(key); image.width = image.height = 0; }
      paintOverview(key, part);
    }
  }
  type Request = { promise: Promise<EdgePixels | null>; callers: Set<() => boolean>; retired: boolean };
  const pending = new Map<string, Request>();
  const world = result.worldCacheKey;
  const restoring = new Map<string, Promise<void>>();
  const freshWorld = newWorld;
  let camera: Bounds | undefined, screen: Bounds | undefined;
  let opacity = 1;
  const easeLate = warmNeighbors && typeof requestAnimationFrame === 'function' &&
    !globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const arriving = new Map<string, number>();
  const revealMs = 85;
  let nextFrame: number | undefined;
  function stopArrivals() {
    arriving.clear();
    if (nextFrame !== undefined) cancelAnimationFrame(nextFrame);
    nextFrame = undefined;
  }
  let current = () => true;
  let marginTimer: ReturnType<typeof setTimeout> | undefined;
  const inside = (area: Bounds | undefined, x: number, y: number) =>
    area && x >= area.left && x < area.right && y >= area.top && y < area.bottom;
  const visible = (x: number, y: number) => (inside(screen, x, y) || inside(camera, x, y)) && current();
  // Workers and disk reads resolve in different orders. A patch belongs to
  // the world, so deliver it to the current camera even if its caller moved.
  function reveal(x: number, y: number, pixels?: EdgePixels | null) {
    if (!pixels || !publish(x, y, pixels)) return;
    // Only a genuine miss on a previously painted frame needs a transition.
    // The opening, warm cache, and patches ahead of the camera stay exact.
    if (easeLate && inside(screen, x, y)) arriving.set(x + ',' + y, performance.now());
    if (awaitingPaint) return;
    awaitingPaint = true;
    redraw();
  }
  async function restore(keys: string[], region?: Bounds) {
    if (!world || !partPrefix || !keys.length) return;
    const pendingRead = region && openingOwner && takeEdgePatches(openingOwner, world, partPrefix, region);
    openingOwner = undefined;
    const hits = await (pendingRead ?? readWorldParts<EdgePixels | null>(world, partPrefix, keys));
    if (!disposed) for (const [key, value] of hits) {
      if (cached.has(key) || !validEdgePixels(value)) continue;
      cached.set(key, value);
      if ((camera || screen) && value) {
        const [x, y] = key.split(',').map(Number);
        if (visible(x, y)) reveal(x, y, value);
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
    if (!wanted()) return null;
    const pad = EDGE_DECAL_HALO;
    const scenes = await field.nearby!(x - pad, y - pad, size + 2 * pad, size + 2 * pad, []);
    const requireCurrentSeed = () => {
      if (!field.current()) throw new DOMException('Obsolete edge generation', 'AbortError');
    };
    requireCurrentSeed();
    const localY = y - plane * WORLD_HEIGHT;
    const cx = Math.floor((x + owner.width * 256) / 512);
    const cy = Math.floor((localY - WORLD_TOP) / 512);
    const cell = cy * owner.width + (cx % owner.width + owner.width) % owner.width;
    const coarse = owner.owners[cell], owned = coarse >= 0, stub = owner.mountainStubs?.has(cell);
    if (!wanted()) return null;
    // Nearby includes the full halo. A protected chunk with artwork only
    // in the halo cannot pass accepts() for any pixel in this patch.
    if (!owned && !stub && !scenes.some(s => {
      const c = s.clip ?? s;
      if (![s.x, s.y, c.x, c.y].every(Number.isInteger)) return true;
      const left = Math.max(x, s.x, c.x), top = Math.max(y, s.y, c.y);
      const right = Math.min(x + size, s.x + s.width, c.x + c.width);
      const bottom = Math.min(y + size, s.y + s.height, c.y + c.height);
      for (let row = top; row < bottom; row++) {
        const offset = (row - s.y) * s.width - s.x;
        for (let col = left; col < right; col++)
          if (s.grid[offset + col] !== SCENE_UNTOUCHED) return true;
      }
      return false;
    })) return null;
    const accepts = (i: number) => {
      if (owned && coarse !== owner.waterShore) return true;
      const wx = x + i % size, wy = y + Math.floor(i / size);
      if ((owned || stub) && owner.at(wx, wy - plane * WORLD_HEIGHT) >= 0) return true;
      return scenes.some(s => {
        const dx = wx - s.x, dy = wy - s.y;
        const clip = s.clip;
        return (!clip || (wx >= clip.x && wy >= clip.y && wx < clip.x + clip.width && wy < clip.y + clip.height)) &&
          dx >= 0 && dx < s.width && dy >= 0 && dy < s.height && s.grid[dy * s.width + dx] !== SCENE_UNTOUCHED;
      });
    };
    let data: Uint8ClampedArray<ArrayBuffer> | undefined;
    if ((field.lattice || result.worldCacheKey) && pool && !workerFailed) {
      const request = { x, y, width: size, height: size, scenes,
        queueEdge: navigation && warmNeighbors && !!visible(x, y),
        window: field.lattice ? edgeLatticeWindow(field.lattice, field.worldSize, x, y, size, size) : undefined };
      try {
        const output = await pool.render(context(field), request, lifetime.signal, () => {
          if (!wanted()) throw new DOMException('Obsolete edge patch', 'AbortError');
          if (inside(screen, x, y)) return 0;
          return camera && !inside(camera, x, y) ? 1000 : 1;
        });
        if (!wanted()) return null;
        data = new Uint8ClampedArray(output.pixels);
        if (!owned || coarse === owner.waterShore) {
          const rgba = new Uint32Array(data.buffer);
          for (let i = 0; i < rgba.length; i++) if (data[i * 4 + 3] && !accepts(i)) rgba[i] = 0;
        }
      } catch (error) {
        if (!wanted()) return null;
        if (!workerFailed) console.warn('[Terrain edges] Worker unavailable, using local material resolver', error);
        workerFailed = true;
      }
    }
    const image = data ? new ImageData(data, size, size) : new ImageData(size, size);
    if (!data) {
      fallbackReader ??= createEdgeMaterialReader(field.materialAt);
      const local = { ...field, nearby: undefined, current: () => field.current() && wanted(), readMaterials: fallbackReader };
      const work = fallbackQueue.then(() => local.current()
        ? paintWorldSceneEdges(image.data, size, 0, x, y, size, size, local, scenes, accepts) : undefined);
      fallbackQueue = work.catch(() => {});
      await work;
    }
    if (!wanted()) return null;
    requireCurrentSeed();
    mask.clear(image.data, x, y, size, size, 'both');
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
      if (visible(x, y)) return true;
      for (const caller of request.callers) if (caller()) return true;
      request.retired = true;
      return false;
    };
    const work = Promise.resolve().then(async () => {
      if (!active()) return null;
      const pixels = await render(x, y, active);
      if (active()) {
        cached.set(key, pixels);
        if (visible(x, y)) reveal(x, y, pixels);
      }
      return pixels;
    }).finally(() => { if (pending.get(key) === request) pending.delete(key); });
    request.promise = work;
    pending.set(key, request);
    return work;
  }
  function tiles(area: Bounds) {
    const list = [];
    for (let y = Math.max(bounds.top, Math.floor(area.top / size) * size); y < Math.min(bounds.bottom, area.bottom); y += size)
      for (let x = Math.max(bounds.left, Math.floor(area.left / size) * size); x < Math.min(bounds.right, area.right); x += size)
        list.push({ x, y });
    return list;
  }
  async function preparePatches(ready: { x: number; y: number }[], wanted: () => boolean, region?: Bounds, ahead = false) {
    if (!wanted()) return;
    const missing = ready.map(({ x, y }) => x + ',' + y).filter(key => !cached.has(key) && !pending.has(key));
    const fresh = new Map<string, EdgePixels | null>();
    if (newWorld && world && missing.length) {
      // This identity was just generated. Do not compete with its upload
      // write by reading patches which have never existed.
      newWorld = false;
      pool?.prepareEdgeWorkers(Math.min(lanes, missing.length));
    } else if (!freshWorld && world && partPrefix && missing.length) {
      // A slow or unavailable disk must never hold the camera. Late hits can
      // still satisfy patches the workers haven't reached.
      const unread = missing.filter(key => !restoring.has(key));
      if (unread.length) {
        const read = restore(unread, region).finally(() => {
          for (const key of unread) restoring.delete(key);
        });
        for (const key of unread) restoring.set(key, read);
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const reads = new Set(missing.map(key => restoring.get(key)));
      await Promise.race([Promise.all(reads), new Promise<void>(done => { timer = setTimeout(done, 32); })]);
      clearTimeout(timer);
    }
    let next = 0;
    async function lane() {
      const checkpoint = createGenerationCheckpoint();
      while (next < ready.length && wanted()) {
        const { x, y } = ready[next++];
        const key = x + ',' + y;
        if (!cached.has(key)) {
          const pixels = await get(x, y, wanted);
          if (wanted() && world && partPrefix) fresh.set(key, pixels);
        }
        // A worker response is already a new browser task. An extra yield
        // here makes the next dispatch wait behind the viewport's repaint.
        if (!pool || workerFailed) {
          const pause = checkpoint();
          if (pause) await pause;
        }
      }
    }
    const depth = navigation && warmNeighbors && pool && !workerFailed ? 2 : 1;
    await Promise.all(Array.from({ length: Math.min(ready.length, ahead ? 1 : lanes * depth) }, lane));
    if (world && partPrefix && fresh.size) void saveWorldParts(world, partPrefix, fresh);
  }
  // Complete a geographic area once. Zooms inside it share the same native
  // patches. A whole-world overview must never enqueue billions of pixels.
  let preparation: { area: Bounds; done: Promise<void> } | undefined;
  let complete: Bounds | undefined, failed: Bounds | undefined;
  let awaitingPaint = false;
  const nothingPending = Promise.resolve();
  let navigation = false;
  const contains = (outer: Bounds | undefined, inner: Bounds) => !!outer && inner.left >= outer.left
    && inner.top >= outer.top && inner.right <= outer.right && inner.bottom <= outer.bottom;
  function regionFor(area: Bounds, displayWidth: number, displayHeight: number) {
    return edgePatchRegion(area, displayWidth, displayHeight, bounds, warmNeighbors);
  }
  // OSD springs draw intermediate views that need not intersect the
  // destination. Make hot patches drawable before selecting a painter.
  // Keep this work separate so a passing frame never cancels the target.
  function beginFrame(area: Bounds, width: number, height: number) {
    if (disposed) return;
    opacity = edgeDetailWeight(area, width, height, bounds, warmNeighbors);
    if (!navigation) return;
    const region = opacity > 0 ? regionFor(area, width, height) : undefined;
    if (!region) { screen = undefined; stopArrivals(); return; }
    if (screen && contains(screen, region) && contains(region, screen)) return;
    screen = region;
    if (!current() || contains(complete, region)) return;
    const missing = [];
    for (const { x, y } of tiles(region)) {
      const key = x + ',' + y;
      const pixels = cached.get(key);
      if (pixels) publish(x, y, pixels);
      else if (pixels === undefined && !inside(camera, x, y) && !pending.has(key))
        missing.push({ x, y });
    }
    if (missing.length) {
      const wanted = () => !disposed && screen === region && current();
      // A single lane can follow the camera without competing with a
      // whole destination on a long jump. The normal request retries it.
      void preparePatches(missing, wanted, undefined, true).catch(() => {});
    }
  }
  // The direct GPU path never goes through terrain's worker preloader.
  // Once the native view is complete, use one spare lane for a single
  // margin around it. Leave the patches sparse and unpublished until entry.
  function warmMargin(region: Bounds, area: Bounds, width: number, height: number) {
    if (!warmNeighbors || !pool || workerFailed || !world || area.right - area.left > width * 2 ||
        area.bottom - area.top > height * 2 || (area.right - area.left) * (area.bottom - area.top) > 2 * nativeAreaBudget) return;
    const wanted = () => !disposed && camera === region && current() && !workerFailed;
    marginTimer = setTimeout(() => {
      if (!wanted()) return;
      const margin = (region.right - region.left) * (region.bottom - region.top) <= 12 * size * size ? size * 2 : size;
      const adjacent = tiles({ left: region.left - margin, top: region.top - margin,
        right: region.right + margin, bottom: region.bottom + margin });
      const distance = ({ x, y }: { x: number; y: number }) =>
        Math.max(0, area.left - x - size, x - area.right) ** 2 +
        Math.max(0, area.top - y - size, y - area.bottom) ** 2;
      const nearby = adjacent.filter(({ x, y }) => !visible(x, y) && !cached.has(x + ',' + y))
        .sort((a, b) => distance(a) - distance(b)).slice(0, 32);
      if (nearby.length) void preparePatches(nearby, wanted, undefined, true).catch(() => {
        // Visible requests still retry any failed speculative work.
      });
    }, 120);
  }
  function prepare(area: Bounds, displayWidth: number, displayHeight: number, currentSeed = () => true): Promise<void> {
    if (inlineEdges && pool && !disposed && currentSeed()) borders.prepare(area);
    const region = regionFor(area, displayWidth, displayHeight);
    if (navigation && !disposed) {
      current = currentSeed;
      if (!region || !camera || !contains(camera, region) || !contains(region, camera)) {
        clearTimeout(marginTimer);
        camera = region;
        if (region && contains(complete, region)) warmMargin(region, area, displayWidth, displayHeight);
      }
    }
    if (disposed || !region || contains(complete, region)) { preparation = undefined; return nothingPending; }
    if (preparation && contains(preparation.area, region)) {
      const pending = preparation.area;
      const pixels = (region.right - region.left) * (region.bottom - region.top);
      // A zoom can narrow a running overview to a handful of patches. Publish
      // the destination as soon as those patches finish, using the same cache.
      if ((pending.right - pending.left) * (pending.bottom - pending.top) <= pixels * 2) return preparation.done;
    }
    const ready = tiles(region);
    if (navigation && currentSeed()) {
      // Reuse completed work before the next draw, without waiting for
      // a disk lookup or a remote corner of the newly exposed strip.
      for (const { x, y } of ready) reveal(x, y, cached.get(x + ',' + y));
      const cx = (area.left + area.right - size) / 2, cy = (area.top + area.bottom - size) / 2;
      const distance = ({ x, y }: { x: number; y: number }) => (x - cx) ** 2 + (y - cy) ** 2;
      ready.sort((a, b) => distance(a) - distance(b));
    }
    const wanted = () => !disposed && currentSeed() && preparation?.area === region;
    let added = false;
    const done = Promise.resolve().then(async () => {
      await preparePatches(ready, wanted, region);
      if (!wanted()) return;
      for (const { x, y } of ready) {
        const pixels = cached.get(x + ',' + y);
        if (pixels && publish(x, y, pixels)) added = true;
      }
      complete = region;
      if (added) {
        awaitingPaint = true;
        redraw();
      }
      if (camera === region) warmMargin(region, area, displayWidth, displayHeight);
    }).catch(error => {
      if (wanted()) { preparation = undefined; failed = region; }
      throw error;
    });
    preparation = { area: region, done };
    return done;
  }
  // With no painter the same test stops when visible patches exceed the
  // caller's upload budget. A distant patch must not force a full
  // WebGL-to-Canvas copy on every frame.
  function drawVisible<T extends { x: number; y: number }>(entries: Map<string, T>, span: number, area: Bounds,
    draw?: (part: T, key: string) => void, budget = 0) {
    if (!entries.size) return false;
    const left = Math.floor(Math.max(bounds.left, area.left) / span) * span;
    const top = Math.floor(Math.max(bounds.top, area.top) / span) * span;
    const right = Math.min(area.right, bounds.right), bottom = Math.min(area.bottom, bounds.bottom);
    if (left >= right || top >= bottom) return false;
    // Fractional scaling blends adjacent patch borders. Always paint in
    // world order, even when the cache fills in a different order mid-pan.
    // A count-only query can still scan a smaller sparse inventory.
    if (draw || Math.ceil((right - left) / span) * Math.ceil((bottom - top) / span) < entries.size) {
      for (let y = top; y < bottom; y += span) for (let x = left; x < right; x += span) {
        const key = x + ',' + y, piece = entries.get(key);
        if (!piece) continue;
        if (draw) draw(piece, key);
        else if (budget-- === 0) return true;
      }
    } else {
      for (const piece of entries.values()) if (piece.x < right && piece.x + span > area.left &&
        piece.y < bottom && piece.y + span > area.top && budget-- === 0) return true;
    }
    return false;
  }
  // Only this coordinator schedules work. Tile sources just need the painter.
  const painter: Omit<typeof borders, 'prepare'> = borders;
  return {
    bounds,
    borders: painter,
    setMaterialPreview,
    setEntranceMasks,
    beginFrame,
    // A camera that has reached its target should show every edge already
    // available. Advance an existing fade over the last two display pixels.
    // Never restart a fade on reversal or affect a later stationary arrival.
    finishEdgeReveal(remaining: number) {
      if (!arriving.size || !(remaining < 2)) return;
      if (remaining < .125) { stopArrivals(); return; }
      const latest = performance.now() - revealMs * (1 - remaining * .5);
      for (const [key, start] of arriving) if (start > latest) arriving.set(key, latest);
    },
    hasVisibleDetail(area: Bounds, scale: number, budget = 0) {
      if (opacity <= 0) return false;
      return scale <= 1 / reduction ? drawVisible(overview, size * reduction, area, undefined, budget)
        : drawVisible(published, size, area, undefined, budget);
    },
    prepare,
    async prefetch(area: Bounds, displayWidth: number, displayHeight: number, wanted: () => boolean, ahead = false) {
      if (!pool || workerFailed || disposed || !wanted() || (ahead && !warmNeighbors)) return;
      const region = regionFor(area, displayWidth, displayHeight);
      if (!region || contains(complete, region) || contains(preparation?.area, region)) return;
      // Warm original edge samples alongside the matching native terrain. Keep
      // them out of the displayed overview until an actual camera needs them.
      await preparePatches(tiles(region), () => !disposed && wanted(), undefined, ahead);
    },
    setNavigation(enabled: boolean) {
      navigation = enabled;
      if (enabled && warmNeighbors) warm();
      if (!enabled) {
        clearTimeout(marginTimer);
        screen = camera = preparation = undefined;
        stopArrivals();
        opacity = 1;
      }
    },
    ready(area: Bounds, width: number, height: number, forSnapshot = false) {
      // A completed worker reply can still be one frame ahead of the canvas.
      if (forSnapshot && (disposed || awaitingPaint)) return false;
      const region = regionFor(area, width, height);
      if (disposed || !region || contains(complete, region)) return true;
      if (!forSnapshot && contains(failed, region)) return true;
      for (let y = region.top; y < region.bottom; y += size) for (let x = region.left; x < region.right; x += size) {
        const key = x + ',' + y;
        if (!published.has(key) && cached.get(key) !== null) return false;
      }
      return true;
    },
    viewport(ctx: CanvasRenderingContext2D, area: Bounds, scale: number, ox: number, oy: number,
      paint?: (image: CanvasImageSource, x: number, y: number, size: number) => void) {
      if (disposed) return;
      awaitingPaint = false;
      if (!navigation) void prepare(area, ctx.canvas.width, ctx.canvas.height)
        .catch(error => { if (!disposed) console.warn('[Terrain edges] Detail unavailable', error); });
      if (opacity <= 0) {
        if (!warmNeighbors) { cacheLimit = minimumCache; trimBitmaps(); }
        return;
      }
      const now = arriving.size ? performance.now() : 0;
      for (const [key, time] of arriving) {
        const patch = published.get(key)!;
        if (now - time >= revealMs || !inside(screen, patch.x, patch.y)) arriving.delete(key);
      }
      ctx.save();
      const alpha = ctx.globalAlpha * opacity;
      ctx.globalAlpha = alpha;
      ctx.imageSmoothingEnabled = scale < 1;
      // Reserve decoded canvases only for patches that actually draw.
      // Empty cells and the largest view ever visited must not grow the LRU.
      let drawn = 0;
      if (scale <= 1 / reduction) {
        const span = size * reduction;
        drawVisible(overview, span, area, ({ canvas, x, y }) => paint
          ? paint(canvas, x - ox, y - oy, span) : ctx.drawImage(canvas, x - ox, y - oy, span, span));
      } else {
        drawVisible(published, size, area, ({ pixels, x, y }, key) => {
          cacheLimit = Math.max(cacheLimit, ++drawn);
          const start = arriving.get(key);
          if (start !== undefined) ctx.globalAlpha = alpha * (.15 + .85 * (now - start) / revealMs);
          if (paint) paint(bitmap(key, pixels), x - ox, y - oy, size);
          else ctx.drawImage(bitmap(key, pixels), x - ox, y - oy);
          if (start !== undefined) ctx.globalAlpha = alpha;
        });
      }
      ctx.restore();
      cacheLimit = Math.max(minimumCache, drawn);
      trimBitmaps();
      if (arriving.size) {
        awaitingPaint = true;
        if (nextFrame === undefined) nextFrame = requestAnimationFrame(() => {
          nextFrame = undefined;
          if (!disposed && arriving.size) redraw();
        });
      }
    },
    async tile(ctx: CanvasRenderingContext2D, area: Bounds, ox: number, oy: number, wanted: () => boolean) {
      const ready = tiles(area);
      await preparePatches(ready, () => !disposed && wanted());
      if (disposed || !wanted()) return;
      for (const { x, y } of ready) {
        const key = x + ',' + y, pixels = cached.get(key);
        if (pixels) {
          publish(x, y, pixels);
          ctx.drawImage(bitmap(key, published.get(key)!.pixels), x - ox, y - oy);
        }
      }
    },
    dispose() {
      borders.dispose();
      stopArrivals();
      clearTimeout(marginTimer);
      screen = camera = undefined;
      restoring.clear();
      disposed = true; preparation = undefined; published.clear();
      for (const canvas of decoded.values()) canvas.width = canvas.height = 0;
      for (const { canvas } of overview.values()) canvas.width = canvas.height = 0;
      lifetime.abort();
      if (workerContext) pool?.release(workerContext, undefined, !!result.worldCacheKey);
      fallbackReader = undefined;
      edits = []; clipped.clear();
      cached.clear(); decoded.clear(); overview.clear();
    },
  };
}

export type WorldEdgeDetail = ReturnType<typeof createWorldEdgeDetail>;
