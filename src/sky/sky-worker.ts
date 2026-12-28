import { loadSkyPainter } from './art';
import { readMapAsset } from '../asset-transfer';
import { SkyMatte, type MatteRect } from './matte';
import { loadSkyDirectory, skyStripReader } from './matte-strips';
import skyStrips from 'virtual:noitamap-sky-strips';
import { skyOverviewRect } from './overview';
import { skyArt, skyCaptures, type SkyFiles } from './opening-art';
import { startingSky } from './start-state';
import { SkyTileCache } from './tile-cache';
import { bakedImages } from '../telescope/baked-tile-cache';
import type { weatherRuntime, WeatherRequest } from './weather-runtime';

import type { SkyMode } from './modes';

export interface SkySetup {
  seed: number;
  ngPlus: number;
  startedAt: number;
  weatherAt?: number;
}
type Request =
  | WeatherRequest
  | { type: 'prime'; mode: SkyMode; receiving?: boolean; detail?: boolean }
  | ({ type: 'files' } & SkyFiles)
  | { type: 'start'; setup: SkySetup; selection: number; overviewUrl?: string; detail?: boolean }
  | { type: 'release'; selection: number }
  | { type: 'paint'; rect: MatteRect; id: number; selection: number };

function asset(url: URL) {
  return readMapAsset(signal => fetch(url, { signal }), response => {
    if (!response.ok || !response.body) throw Error('Sky asset unavailable: ' + response.status);
    return response.arrayBuffer();
  }, { idleMs: 12_000 });
}
async function unpack(url: URL, source?: ArrayBuffer) {
  const response = new Response(source ?? await asset(url));
  return new Response(response.body!.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

// Prime only the selected capture while the viewer resolves its seed.
const assets = {
  'regular': { matte: new URL('./regular-matte.bin', import.meta.url),
    fine: new URL('./regular-matte-fine.bin', import.meta.url) },
  'ng-plus': { matte: new URL('./ng-plus-matte.bin', import.meta.url),
    fine: new URL('./ng-plus-matte-fine.bin', import.meta.url) },
  'nightmare': { matte: new URL('./nightmare-matte.bin', import.meta.url),
    fine: new URL('./nightmare-matte-fine.bin', import.meta.url) },
};
// Share successful decodes across seeds. A transient offline response must
// not poison subsequent selections for the lifetime of the worker.
function reuseAsset<T>(read: () => Promise<T>) {
  let pending: Promise<T> | undefined;
  return () => pending ??= read().catch(error => { pending = undefined; throw error; });
}
let mode: SkyMode;
let opening: Promise<SkyFiles> | undefined;
let receive: ((files: SkyFiles) => void) | undefined;
const loadPainter = reuseAsset(async () => loadSkyPainter((await opening)?.art ?? await asset(skyArt), mode));
const loadMatte = reuseAsset(async () => {
  const files = assets[mode], strips = skyStrips[mode];
  const read = (url: string) => unpack(new URL(url, import.meta.url));
  const buffer = await loadSkyDirectory(strips, read, () => unpack(files.matte));
  return new SkyMatte(buffer, () => unpack(files.fine), skyStripReader(buffer, strips, read));
});
const loadCapture = reuseAsset(async () => {
  const bytes = await unpack(skyCaptures[mode], (await opening)?.capture);
  const { width, height } = skyOverviewRect;
  if (bytes.byteLength !== width * height * 4) throw Error('Invalid sky overview');
  const rgb = new Uint8ClampedArray(bytes);
  const alpha = new Uint8Array(width * height);
  for (let i = 0; i < alpha.length; i++) { alpha[i] = rgb[i * 4 + 3]; rgb[i * 4 + 3] = 255; }
  const background = paintedCanvas(rgb, width, height, true).transferToImageBitmap();
  self.postMessage({ background }, { transfer: [background] });
  return { rgb, alpha };
});

function paintedCanvas(rgba: Uint8ClampedArray, width: number, height: number, overview = false) {
  const canvas = new OffscreenCanvas(width, height);
  // The overview is painted once and kept for the lifetime of the layer.
  // A GPU reset during startup can otherwise leave a black transferred
  // bitmap even when the display canvas itself has recovered.
  const ctx = canvas.getContext('2d', overview ? { willReadFrequently: true } : undefined);
  if (!ctx) throw Error('Sky canvas unavailable');
  ctx.putImageData(new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
  return canvas;
}

async function decodeOverview(blob: Blob) {
  const image = await createImageBitmap(blob);
  if (image.width === skyOverviewRect.width && image.height === skyOverviewRect.height) return image;
  image.close();
  throw Error('Invalid baked sky overview dimensions');
}

async function bakedOverview(url: string, seed: number) {
  const key = 'sky/' + mode + '/' + new URL(url, self.location.href).pathname.split('/').pop();
  const owner = mode === 'nightmare' ? 'nightmare' : (mode === 'ng-plus' ? 'ng1:' : 'regular:') + seed;
  const saved = await bakedImages.get(key, owner);
  if (saved) {
    try { return await decodeOverview(saved.blob); } catch { /* Fetch a clean copy. */ }
  }
  const blob = await readMapAsset(signal => fetch(url, { signal, cache: 'force-cache' }), response => {
    if (!response.ok) throw Error('Sky overview unavailable: ' + response.status);
    return response.blob();
  }, { idleMs: 3000, retry: false });
  const image = await decodeOverview(blob);
  void bakedImages.put(key, blob, null, undefined, owner);
  return image;
}

type Painter = ReturnType<Awaited<ReturnType<typeof loadSkyPainter>>>;
const skies = new Map<number, { painter: Promise<Painter>; cachePrefix: string }>();
let selection = 0;
const cache = import.meta.env.PROD && typeof indexedDB !== 'undefined' ? new SkyTileCache() : undefined;
let weather: Promise<ReturnType<typeof weatherRuntime>> | undefined;
self.onmessage = async ({ data }: MessageEvent<Request>) => {
  const requestSelection = selection;
  try {
    if (data.type === 'release') { skies.delete(data.selection); return; }
    if (data.type === 'weather-init') {
      const current = selection;
      weather = import('./weather-runtime').then(module => module.weatherRuntime(data, loadMatte(),
        reply => self.postMessage({ ...reply, selection: current }, { transfer: reply.bitmap ? [reply.bitmap] : [] })));
      await weather;
      return;
    }
    if (data.type === 'weather-stop') { (await weather)?.stop(data.id, data.keepView); return; }
    if (data.type === 'weather-presented') { (await weather)?.presented(data.frame); return; }
    if (data.type === 'weather-camera') { (await weather)?.setCamera(data.id, data.camera, data.fading); return; }
    if (data.type === 'weather-foreground') { await (await weather)?.setForeground(data); return; }
    if (data.type === 'weather-view') { await (await weather)?.setView(data); return; }
    if (data.type === 'files') {
      receive?.(data);
      opening = receive = undefined;
      return;
    }
    if (data.type === 'prime') {
      mode = data.mode;
      if (data.receiving) opening = new Promise(done => { receive = done; });
      void Promise.all([loadPainter(), loadCapture()]).catch(() => {});
      // The matte is used by close views and precipitation. The overview
      // carries its own coverage and can render without the extra download.
      if (data.detail) void loadMatte().catch(() => {});
      return;
    }
    if (data.type === 'start') {
      if (data.detail) void loadMatte().catch(() => {});
      const { seed, ngPlus, startedAt } = data.setup;
      selection = data.selection;
      const current = selection;
      const state = startingSky(seed, ngPlus, new Date(startedAt), true, undefined,
        new Date(data.setup.weatherAt ?? startedAt));
      // Precipitation also influences the fog and cloud layers.
      const cachePrefix = [self.location.pathname, mode, seed, ngPlus, Math.floor(startedAt / 3600000), state.type].join('/');
      const painter = loadPainter().then(make => make(state));
      void painter.catch(() => {});
      skies.set(current, { painter, cachePrefix });
      self.postMessage({ ready: true, rain: state.precipitation, selection: current });
      // On a published Daily the same worker revision, world clock and
      // weather can reuse the overview while the neutral capture loads.
      const overviewKey = data.overviewUrl && cachePrefix + '/overview/' + data.overviewUrl;
      const prior = overviewKey ? cache?.read(overviewKey) : undefined;
      const { rgb, alpha } = await loadCapture();
      const ready = await prior;
      if (current !== selection) { ready?.close(); return; }
      const { width, height } = skyOverviewRect;
      if (ready && ready.width === width && ready.height === height) {
        self.postMessage({ overview: ready, selection: current }, { transfer: [ready] });
        return;
      }
      ready?.close();
      let canvas: OffscreenCanvas, fallback = false;
      try {
        const draw = await painter;
        if (current !== selection) return;
        canvas = paintedCanvas(draw(skyOverviewRect, alpha), width, height, true);
        if (overviewKey) void cache?.remember(overviewKey, canvas);
      } catch (error) {
        // Published older skies include the neutral foreground. Subtract it
        // before using the bake as light above the original capture.
        if (!data.overviewUrl) throw error;
        fallback = true;
        const baked = await bakedOverview(data.overviewUrl, seed);
        if (current !== selection) { baked.close(); return; }
        canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        ctx.drawImage(baked, 0, 0); baked.close();
        const pixels = ctx.getImageData(0, 0, width, height);
        for (let i = 0; i < pixels.data.length; i += 4) {
          for (let c = 0; c < 3; c++) pixels.data[i + c] -= rgb[i + c];
        }
        ctx.putImageData(pixels, 0, 0);
      }
      if (current !== selection) return;
      const overview = canvas.transferToImageBitmap();
      self.postMessage({ overview, selection: current, fallback }, { transfer: [overview] });
      return;
    }
    const { rect, id, selection: owner } = data;
    const sky = skies.get(owner);
    if (!sky) return;
    const key = [sky.cachePrefix, rect.x, rect.y, rect.step, rect.width, rect.height].join('/');
    let image = await cache?.read(key);
    if (!skies.has(owner)) { image?.close(); return; }
    if (image === undefined) {
      const alpha = await (await loadMatte()).raster(rect);
      if (!skies.has(owner)) return;
      let canvas: OffscreenCanvas | undefined;
      if (alpha) {
        const draw = await sky.painter;
        if (!skies.has(owner)) return;
        canvas = paintedCanvas(draw(rect, alpha), rect.width, rect.height);
      }
      void cache?.remember(key, canvas);
      image = canvas?.transferToImageBitmap() ?? null;
    }
    if (image) self.postMessage({ id, selection: owner, bitmap: image }, { transfer: [image] });
    else self.postMessage({ id, selection: owner });
  } catch (error) {
    if (data.type === 'weather-init' || data.type === 'weather-view' || data.type === 'weather-camera' ||
        data.type === 'weather-foreground' || data.type === 'weather-stop' || data.type === 'weather-presented') {
      self.postMessage({ weather: 'unavailable', selection: requestSelection, id: 'id' in data ? data.id : 0 });
      return;
    }
    self.postMessage({ id: data.type === 'paint' ? data.id : undefined, selection: 'selection' in data ? data.selection : selection, error: String(error) });
  }
};
