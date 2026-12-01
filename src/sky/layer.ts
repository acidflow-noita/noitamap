import { getCachedMapVersions, getTileData } from '../data_sources/tile_data';
import { loadSkyGuide, skyMapNames, type SkyGuide, type SkyMode } from './mask';
import type { SkyRect } from './parallax';
import type { SkySetup } from './sky-worker';

declare const OpenSeadragon: any;
const tileSize = 512;
let serial = 0;
const active = new WeakMap<object, { key: string; dispose(): void }>();

// Current bakes carry an absolute clock. Earlier CI containers recorded their
// calendar in UTC. A bake without either field can still supply an ISO manifest time.
type BakeClock = { skyStartedAt?: number; calendar?: { year?: number; month: number; day: number; hour?: number } };
export function skyStartTime(bake: BakeClock | null, manifest: string | undefined, selectedAt: number): number {
  if (bake?.skyStartedAt !== undefined && Number.isFinite(new Date(bake.skyStartedAt).getTime())) return bake.skyStartedAt;
  const c = bake?.calendar;
  if (c && c.year !== undefined && c.hour !== undefined) {
    const utc = new Date(Date.UTC(c.year, c.month - 1, c.day, c.hour));
    if (utc.getUTCFullYear() === c.year && utc.getUTCMonth() + 1 === c.month &&
        utc.getUTCDate() === c.day && utc.getUTCHours() === c.hour) return utc.getTime();
  }
  const stamp = manifest && /^\d{4}-\d\d-\d\dT/.test(manifest) ? Date.parse(manifest) : NaN;
  return Number.isFinite(stamp) ? stamp : selectedAt;
}

function makeSource(guide: SkyGuide, setup: SkySetup, left: number, width: number) {
  const top = guide.top, height = guide.height * guide.step;
  const maxLevel = Math.ceil(Math.log2(Math.max(width, height)));
  const source = new OpenSeadragon.TileSource({ width, height, tileSize, tileOverlap: 0, minLevel: 0, maxLevel });
  const id = ++serial;
  let worker: Worker | undefined, stopped = false, next = 0, painting: number | undefined;
  const jobs = new Map<number, { rect: SkyRect; context: any }>();
  const bounds = (level: number, x: number, y: number): SkyRect => {
    const step = 2 ** (maxLevel - level);
    return { x: left + x * tileSize * step, y: top + y * tileSize * step, step,
      width: Math.min(tileSize, Math.ceil(width / step) - x * tileSize),
      height: Math.min(tileSize, Math.ceil(height / step) - y * tileSize) };
  };
  function stop(reason: string) {
    stopped = true;
    worker?.terminate();
    worker = undefined;
    const outstanding = [...jobs.values()];
    jobs.clear();
    for (const { context } of outstanding) context.fail(reason);
  }
  function dispatch() {
    if (stopped || painting !== undefined) return;
    const first = jobs.entries().next();
    if (first.done) return;
    const [jobId, { rect }] = first.value;
    try {
      if (!worker) {
        worker = new Worker(new URL('./sky-worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = ({ data }) => {
          if (painting !== data.id) return;
          painting = undefined;
          const job = jobs.get(data.id);
          jobs.delete(data.id);
          if (job) {
            try {
              if (data.error) throw new Error(data.error);
              const canvas = document.createElement('canvas');
              canvas.width = job.rect.width; canvas.height = job.rect.height;
              const ctx = canvas.getContext('2d');
              if (!ctx) throw new Error('Sky canvas unavailable');
              if (data.rgba) ctx.putImageData(new ImageData(data.rgba, canvas.width, canvas.height), 0, 0);
              job.context.finish(ctx, null, 'context2d');
            } catch (error) { job.context.fail(String(error)); }
          }
          dispatch();
        };
        worker.onerror = e => stop(e.message);
        worker.onmessageerror = () => stop('Unreadable sky tile');
        worker.postMessage({ type: 'start', setup });
      }
      painting = jobId;
      worker.postMessage({ type: 'paint', id: jobId, rect });
    } catch (error) { stop(String(error)); }
  }
  source.__seededSky = true;
  source.hasTransparency = () => true;
  source.getTileUrl = (level: number, x: number, y: number) => `seeded-sky://${id}/${level}/${x}/${y}`;
  const exists = source.tileExists.bind(source);
  source.tileExists = (level: number, x: number, y: number) => {
    if (stopped || !exists(level, x, y)) return false;
    const r = bounds(level, x, y);
    return guide.intersects(r.x, r.y, r.width * r.step, r.height * r.step);
  };
  source.downloadTileStart = (context: any) => {
    if (stopped) { context.fail('Sky layer removed'); return; }
    const jobId = ++next;
    const { level, x, y } = context.tile;
    context.userData = { ...context.userData, skyJob: jobId };
    jobs.set(jobId, { rect: bounds(level, x, y), context });
    dispatch();
  };
  source.downloadTileAbort = (context: any) => {
    const jobId = context.userData?.skyJob;
    if (jobs.delete(jobId) && painting === jobId) worker?.postMessage({ type: 'cancel', id: jobId });
  };
  const originalDestroy = source.destroy.bind(source);
  let destroyed = false;
  source.destroy = () => {
    if (destroyed) return;
    destroyed = true;
    stop('Sky layer removed');
    originalDestroy();
  };
  return source;
}

export function clearSeededSky(viewer: object) { active.get(viewer)?.dispose(); }

export function showSeededSky(viewer: any, mode: SkyMode, seed: number, ngPlus: number, startedAt: number, light: boolean) {
  if (!viewer?.world || typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function' ||
      typeof DecompressionStream !== 'function') return;
  const map = skyMapNames[mode], versions = getCachedMapVersions(map);
  // The winter decision uses UTC month, day and hour. Unlock changes within
  // this snapshot must not restart the worker or invalidate the tile cache.
  const key = JSON.stringify([mode, seed, ngPlus, Math.floor(startedAt / 3600000), light, versions]);
  if (active.get(viewer)?.key === key) return;
  clearSeededSky(viewer);
  let disposed = false, item: any, source: any;
  const roots = getTileData(map).filter(c => !light || /-middle\./.test(c.url));
  const captured = new Set(roots.map(c => c.url.replace(/\.dzi$/, '_files/')));
  const world = viewer.world;
  // Captures can attach asynchronously, including on a cold Daily visit.
  function position() {
    let index = 0, baseEnd = 0;
    for (let i = 0; i < world.getItemCount(); i++) {
      const entry = world.getItemAt(i);
      if (item && entry === item) continue;
      if (captured.has(entry.source?.tilesUrl)) baseEnd = index + 1;
      index++;
    }
    return baseEnd;
  }
  function order(event?: { item?: any }) {
    if (!item || disposed || (event?.item && !captured.has(event.item.source?.tilesUrl))) return;
    const index = position();
    if (world.getItemAt(index) !== item) world.setItemIndex(item, index);
  }
  const refresh = () => showSeededSky(viewer, mode, seed, ngPlus, startedAt, light);
  function dispose() {
    if (disposed) return;
    disposed = true;
    active.delete(viewer);
    world.removeHandler('add-item', order);
    viewer.removeHandler('map-change-start', dispose);
    viewer.removeHandler('map-source-version-change', refresh);
    if (item && world.getIndexOfItem(item) >= 0) world.removeItem(item);
    else source?.destroy();
  }
  active.set(viewer, { key, dispose });
  world.addHandler('add-item', order);
  viewer.addHandler('map-change-start', dispose);
  viewer.addHandler('map-source-version-change', refresh);
  void loadSkyGuide(mode).then(guide => {
    if (disposed) return;
    const captures = roots.map(c => JSON.parse(c.dziContent).Image);
    const left = Math.max(guide.left, Math.min(...captures.map(c => +c.TopLeft.X)));
    const end = Math.min(guide.left + guide.width * guide.step, Math.max(...captures.map(c => +c.TopLeft.X + +c.Size.Width)));
    source = makeSource(guide, { mode, seed, ngPlus, startedAt, light, versions }, left, end - left);
    viewer.addTiledImage({ tileSource: source, x: left, y: guide.top, width: end - left, index: position(),
      success: (event: any) => {
        if (disposed) { world.removeItem(event.item); return; }
        item = event.item;
        order();
      }, error: dispose });
  }).catch(error => {
    if (!disposed) { console.warn('[Sky] Cannot attach panorama', error); dispose(); }
  });
}
