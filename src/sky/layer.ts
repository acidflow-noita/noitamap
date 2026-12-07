import { getTileData } from "../data_sources/tile_data";
import type { MatteRect } from "./matte";
import type { SkySetup } from "./sky-worker";
import { skyOverviewRect } from "./overview";
import { attachSkyOverview, type DrawSkyOverview } from "./overview-layer";
import type { attachWeather } from './weather-layer';
import { localWeatherOptions } from './weather-options';
import type { GenerationResult } from '../telescope/telescope-adapter';
import type { RainSettings } from './start-state';

import { skyCaptureMaps, type SkyMode } from './modes';

interface Session {
  mode: SkyMode;
  setup?: SkySetup;
  key?: string;
  start(setup: SkySetup, overviewUrl?: string): void;
  terrain(generation: GenerationResult): void;
  dispose(restore?: boolean): void;
}
const active = new WeakMap<object, Session>();
// A replacement session keeps the last complete panorama on screen until
// OpenSeadragon can publish the new overview and its detail tiles together.
const displayedOverview = new WeakMap<object, () => void>();
const lastInvalidation = new WeakMap<object, number>();
function nextInvalidation(viewer: object) {
  const stamp = Math.max(Date.now(), (lastInvalidation.get(viewer) ?? 0) + 1);
  lastInvalidation.set(viewer, stamp);
  return stamp;
}
// Current bakes carry an absolute clock. Earlier CI containers recorded their
// calendar in UTC. A bake without either field can still supply an ISO manifest time.
type BakeClock = {
  skyStartedAt?: number;
  calendar?: { year?: number; month: number; day: number; hour?: number };
};
export function skyStartTime(
  bake: BakeClock | null,
  manifest: string | undefined,
  selectedAt: number,
): number {
  if (
    bake?.skyStartedAt !== undefined &&
    Number.isFinite(new Date(bake.skyStartedAt).getTime())
  )
    return bake.skyStartedAt;
  const c = bake?.calendar;
  if (c && c.year !== undefined && c.hour !== undefined) {
    const utc = new Date(Date.UTC(c.year, c.month - 1, c.day, c.hour));
    if (
      utc.getUTCFullYear() === c.year &&
      utc.getUTCMonth() + 1 === c.month &&
      utc.getUTCDate() === c.day &&
      utc.getUTCHours() === c.hour
    )
      return utc.getTime();
  }
  const stamp =
    manifest && /^\d{4}-\d\d-\d\dT/.test(manifest) ? Date.parse(manifest) : NaN;
  return Number.isFinite(stamp) ? stamp : selectedAt;
}

export function clearSeededSky(viewer: object) {
  active.get(viewer)?.dispose();
}

type Capture = { x: number; y: number; width: number; height: number };

function captureRegion(image: any, tile: any, capture: Capture): MatteRect {
  const source = image.source;
  const step = 2 ** (source.maxLevel - tile.level);
  const x =
    tile.x * source.getTileWidth(tile.level) -
    (tile.x ? source.tileOverlap : 0);
  const y =
    tile.y * source.getTileHeight(tile.level) -
    (tile.y ? source.tileOverlap : 0);
  const bounds = source.getTileBounds(tile.level, tile.x, tile.y, true);
  return {
    x: capture.x + x * step,
    y: capture.y + y * step,
    step,
    width: Math.ceil(bounds.width),
    height: Math.ceil(bounds.height),
  };
}

export function selectedSky(viewer: object) { return active.get(viewer)?.setup; }

export function setWeatherTerrain(viewer: object, generation: GenerationResult | null) {
  if (generation) active.get(viewer)?.terrain(generation);
}

export function primeSeededSky(viewer: any, mode: SkyMode = 'regular'): Session | undefined {
  const current = active.get(viewer);
  return current?.mode === mode ? current : createSkySession(viewer, mode, current);
}

function createSkySession(viewer: any, mode: SkyMode, previous?: Session): Session | undefined {
  if (!viewer?.world || typeof Worker !== "function" || typeof OffscreenCanvas !== "function" ||
      typeof DecompressionStream !== "function") return;
  const captures = new Map<string, Capture>();
  for (const entry of getTileData(skyCaptureMaps[mode])) {
    const d = JSON.parse(entry.dziContent).Image;
    captures.set(entry.url.replace(/\.dzi$/, "_files/"), {
      x: +d.TopLeft.X,
      y: +d.TopLeft.Y,
      width: +d.Size.Width,
      height: +d.Size.Height,
    });
  }
  let worker: Worker;
  try {
    worker = new Worker(new URL("./sky-worker.ts", import.meta.url), { type: "module" });
    worker.postMessage({ type: "prime", mode });
  } catch (error) {
    console.warn("[Sky] Worker unavailable", error);
    return;
  }
  previous?.dispose(false);
  const hadCapture = Array.from({ length: viewer.world.getItemCount() }, (_, i) => viewer.world.getItemAt(i))
    .some(item => captures.has(item.source?.tilesUrl));
  let nextOverview: (() => void) | undefined;
  let drawOverview: DrawSkyOverview | undefined;
  let weather: ReturnType<typeof attachWeather>, rain: RainSettings | null = null;
  let terrain: { seed: number; width: number; pixels: Uint32Array; surfaceCells?: Uint16Array } | undefined;
  let attaching = false;
  const selected = performance.now();
  async function startWeather() {
    if (!rain || !overviewReady || !terrain || attaching || weather || disposed || !session.setup ||
        localWeatherOptions().mode === 'off') return;
    attaching = true;
    try {
      const { surfaceCells: cells, seed } = terrain;
      // Leave the first draw and map input ahead of optional precipitation.
      await new Promise<void>(resolve => {
        if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), { timeout: 750 });
        else requestAnimationFrame(() => resolve());
      });
      if (disposed) return;
      const [{ attachWeather }, landmarks] = await Promise.all([
        import('./weather-layer'),
        cells?.length ? import('../telescope/ng-plus-surface-landmarks').then(m => m.loadNGPlusSurfaceLandmarkMasks()) : undefined,
      ]);
      if (disposed) return;
      weather = attachWeather(viewer, worker, seed, rain, { ...terrain, landmarks, capture: mode }, selected);
    } catch (error) { console.warn('[Weather] Cannot start precipitation', error); }
    finally { attaching = false; }
  }
  let overviewReady = false;
  let disposed = false,
    ready = false,
    sequence = 0;
  type PaintResult = ImageBitmap | 'overview' | 'failed' | undefined;
  type Paint = {
    id: number;
    rect: MatteRect;
    stale: () => boolean;
    done: (result?: PaintResult) => void;
  };
  const inFlight = new Map<number, Paint>();
  const queue = new Map<number, Paint>();
  let releaseSwap: (() => void) | undefined;
  const swap = displayedOverview.has(viewer)
    ? new Promise<void>(resolve => { releaseSwap = resolve; })
    : undefined;
  let refreshing = false;
  let pendingDetails = 0;
  const failedTiles = new Set<any>();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 1000;

  function retryDetail(tile: any) {
    failedTiles.add(tile);
    if (retryTimer !== undefined) return;
    retryTimer = setTimeout(async () => {
      if (swap) await swap;
      if (disposed) return;
      retryTimer = undefined;
      const tiles = [...failedTiles].filter(tile => tile.loaded || tile.loading);
      failedTiles.clear();
      if (tiles.length) {
        retryDelay = Math.min(30000, retryDelay * 2);
        await viewer.world.requestTileInvalidateEvent(tiles, nextInvalidation(viewer), true);
      }
      if (!failedTiles.size && retryTimer === undefined) retryDelay = 1000;
    }, retryDelay);
  }

  function presentOverview() {
    if (disposed || !overviewReady || !nextOverview || pendingDetails) return;
    displayedOverview.get(viewer)?.();
    displayedOverview.set(viewer, nextOverview);
    nextOverview = undefined;
    releaseSwap?.();
    releaseSwap = undefined;
  }

  function dispatch() {
    if (disposed || !overviewReady) return;
    // At the overview's own resolution the bitmap already contains the
    // complete sky and capture. Drawing its crop avoids a second worker pass.
    if (drawOverview) for (const task of queue.values()) {
      if (task.rect.step < skyOverviewRect.step) continue;
      queue.delete(task.id);
      task.done(task.stale() ? undefined : 'overview');
    }
    if (!ready) return;
    clearTimeout(startupTimeout);
    if (inFlight.size >= 4 || !queue.size) return;
    const view = viewer.viewport?.getBounds(true);
    function visible(rect: MatteRect) {
      return !!view && rect.x < view.x + view.width && rect.y < view.y + view.height &&
        rect.x + rect.width * rect.step > view.x && rect.y + rect.height * rect.step > view.y;
    }
    // The capture loader also warms whole-world overviews. Visible detail
    // goes first, and independent disk-cache hits can decode concurrently.
    const pending = [...queue.values()].sort((a, b) =>
      Number(visible(b.rect)) - Number(visible(a.rect)) || a.rect.step - b.rect.step);
    for (const task of pending) {
      queue.delete(task.id);
      if (task.stale()) {
        task.done();
        continue;
      }
      inFlight.set(task.id, task);
      worker.postMessage({ type: "paint", id: task.id, rect: task.rect });
      if (inFlight.size >= 4) break;
    }
  }
  // OSD owns the original WebP and the two-pixel overlap. Add the missing
  // sky contribution to a working copy of that same tile. At reduced zoom
  // the capture already includes the foreground's weighted contribution.
  async function apply(event: any) {
    const base = captures.get(event.tiledImage?.source?.tilesUrl);
    if (!base || event.outdated()) return;
    const rect = captureRegion(event.tiledImage, event.tile, base);
    if (rect.y >= 512 || rect.y + rect.height * rect.step <= -31744) return;
    const waitForSwap = releaseSwap && swap;
    // Only tiles from the old cache are required for the switch. New tile
    // downloads wait for that switch too, but cannot hold it open during a pan.
    const replacingTile = !!waitForSwap && refreshing &&
      event.tiledImage.lastDrawn.some((entry: any) => entry.tile === event.tile);
    if (replacingTile) pendingDetails++;
    const id = ++sequence;
    let bmp: ImageBitmap | undefined;
    try {
      const result = await new Promise<PaintResult>((done) => {
        queue.set(id, { id, rect, stale: event.outdated, done });
        dispatch();
      });
      if (typeof result !== 'string') bmp = result;
      if (result === undefined || disposed || event.outdated()) return;
      if (result === 'failed') {
        retryDetail(event.tile);
        // The overview contains downsampled terrain as well as sky. Preserve
        // the last sharp composite while the sky retries. A new tile already
        // has its original capture in OSD's cache.
        const tile = event.tile;
        const previous = tile.getCache?.();
        if (previous && previous !== tile.getCache(tile.originalCacheKey)) {
          const copy = await previous.getDataAs('context2d', true);
          if (copy && !disposed && !event.outdated()) await event.setData(copy, 'context2d');
        }
        return;
      }
      const ctx = await event.getData("context2d");
      if (disposed || event.outdated()) return;
      ctx.save();
      try {
        if (result === 'overview') {
          // dispatch only picks the panorama at its own resolution or coarser.
          ctx.globalCompositeOperation = "source-over";
          drawOverview?.(ctx, rect);
        } else {
          ctx.globalCompositeOperation = "lighter";
          ctx.drawImage(result, 0, 0);
          failedTiles.delete(event.tile);
        }
      } finally {
        ctx.restore();
      }
    } finally {
      bmp?.close();
      if (replacingTile) {
        pendingDetails--;
        presentOverview();
      }
      // OSD still draws the old cache entry until this handler returns.
      if (waitForSwap) await waitForSwap;
    }
  }
  // An interrupted first load can fire tile-loaded while OSD is already
  // painting the replacement seed on the same tile. OSD's processing promise
  // resolves when that newer cache entry is ready to draw.
  const finishCaptureLoad = ({ tile, tiledImage }: any) => {
    if (tile.processing && captures.has(tiledImage.source?.tilesUrl))
      return tile.processingPromise;
  };
  const refresh = () => {
    const stamp = nextInvalidation(viewer);
    for (let i = 0; i < viewer.world.getItemCount(); i++) {
      const item = viewer.world.getItemAt(i);
      const region = captures.get(item.source?.tilesUrl);
      if (!region) continue;
      // Repaint sky from OSD's resident originals. A seed change must not
      // unload captured terrain, including detail from a recently panned view.
      void item.requestInvalidate(true, false, stamp);
    }
  };
  // A failed seed lookup must release ordinary capture tiles as well.
  let startupTimeout = setTimeout(() => fail("The sky seed did not resolve"), 15000);
  function dispose(restore = true) {
    if (disposed) return;
    disposed = true;
    active.delete(viewer);
    clearTimeout(startupTimeout);
    clearTimeout(retryTimer);
    failedTiles.clear();
    drawOverview = undefined;
    nextOverview?.();
    const displayed = displayedOverview.get(viewer);
    if (restore) {
      displayed?.();
      displayedOverview.delete(viewer);
    }
    releaseSwap?.();
    weather?.dispose();
    worker.terminate();
    for (const task of inFlight.values()) task.done();
    inFlight.clear();
    for (const task of queue.values()) task.done();
    queue.clear();
    viewer.removeHandler("map-change-start", dispose);
    viewer.removeHandler("before-destroy", dispose);
    viewer.removeHandler("tile-loaded", finishCaptureLoad);
    (viewer.viewer ?? viewer).removeHandler("tile-invalidated", apply);
    if (restore && (ready || displayed) && !(viewer.viewer ?? viewer).isDestroyed?.()) refresh();
  }
  const fail = (error: unknown) => {
    if (!disposed) {
      console.warn("[Sky] Cannot paint capture", error);
      dispose();
    }
  };
  worker.onerror = (event) => fail(event.message);
  worker.onmessageerror = () => fail("Unreadable tile");
  worker.onmessage = ({ data }) => {
    if (data.weather) { if (weather) weather.receive(data); else data.bitmap?.close(); return; }
    if (data.error && data.id === undefined) {
      fail(data.error);
      return;
    }
    if (disposed) {
      data.overview?.close();
      data.bitmap?.close();
      return;
    }
    if (data.overview) {
      nextOverview = attachSkyOverview(viewer, data.overview, captures, draw => {
        if (disposed) return;
        drawOverview = draw;
        overviewReady = true;
        presentOverview();
        dispatch();
        void startWeather();
      });
      // The overview may already be ready when attachSkyOverview returns.
      presentOverview();
    } else if (data.ready) {
      ready = true;
      rain = data.rain;
      void startWeather();
      dispatch();
    } else if (inFlight.has(data.id)) {
      inFlight.get(data.id)!.done(data.error ? 'failed' : data.bitmap);
      inFlight.delete(data.id);
      dispatch();
    } else data.bitmap?.close();
  };
  const session: Session = {
    mode,
    dispose,
    terrain(generation) {
      if (generation.seed !== session.setup?.seed || generation.ngPlus !== session.setup.ngPlus) return;
      terrain = { seed: generation.seed, width: generation.worldSize, pixels: generation.biomeData.pixels,
        surfaceCells: generation.biomeData.ngPlusSurfaceCells };
      void startWeather();
    },
    start(setup, overviewUrl) {
      session.setup = setup;
      clearTimeout(startupTimeout);
      startupTimeout = setTimeout(() => fail("The sky did not finish loading"), 15000);
      worker.postMessage({ type: "start", setup, ...(overviewUrl && { overviewUrl }) });
      if (hadCapture) {
        refreshing = true;
        try { refresh(); }
        finally { refreshing = false; }
      }
    },
  };
  active.set(viewer, session);
  viewer.addHandler("map-change-start", dispose);
  viewer.addHandler("before-destroy", dispose);
  viewer.addHandler("tile-loaded", finishCaptureLoad);
  // OSD awaits this hook before marking a newly downloaded tile drawable.
  // Ordinary black capture pixels must never win a race against the sky.
  // Register before async tile handlers so all resident tiles join the batch
  // during requestInvalidate, before any new downloads can arrive.
  (viewer.viewer ?? viewer).addHandler("tile-invalidated", apply, null, 1);
  return session;
}

export function showSeededSky(viewer: any, seed: number, ngPlus: number, startedAt: number, overviewUrl?: string, mode: SkyMode = ngPlus ? "ng-plus" : "regular") {
  const clock = localWeatherOptions().stamp;
  if (clock !== undefined && Math.floor(clock / 3600000) !== Math.floor(startedAt / 3600000)) {
    startedAt = clock; overviewUrl = undefined;
  }
  const key = JSON.stringify([mode, seed, ngPlus, Math.floor(startedAt / 3600000)]);
  const previous = active.get(viewer);
  if (previous?.key === key) return;
  const session = previous?.key ? createSkySession(viewer, mode, previous) : primeSeededSky(viewer, mode);
  if (session) {
    session.key = key;
    session.start({ seed, ngPlus, startedAt }, overviewUrl);
  }
}
