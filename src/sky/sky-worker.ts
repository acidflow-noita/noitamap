import { painterFromArchive } from './art';
import { SkyMatte, type MatteRect } from './matte';
import { paintSkyOverview, skyOverviewRect } from './overview';
import { startingSky } from './start-state';
import { SkyTileCache } from './tile-cache';
import { bakedImages } from '../telescope/baked-tile-cache';
import type { weatherRuntime, WeatherRequest } from './weather-runtime';

import type { SkyMode } from './modes';

export interface SkySetup {
  seed: number;
  ngPlus: number;
  startedAt: number;
}
type Request =
  | WeatherRequest
  | { type: 'prime'; mode: SkyMode }
  | { type: 'start'; setup: SkySetup; overviewUrl?: string }
  | { type: 'paint'; rect: MatteRect; id: number };

async function asset(url: URL | string, timeout = 12000, cache: RequestCache = 'default') {
  const response = await fetch(url, { cache, signal: AbortSignal.timeout(timeout) });
  if (!response.ok || !response.body) throw Error('Sky asset unavailable: ' + response.status);
  return response;
}
async function unpack(url: URL) {
  const response = await asset(url);
  return new Response(response.body!.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

// Prime only the selected capture while the viewer resolves its seed.
const assets = {
  'regular': { matte: new URL('./regular-matte.bin', import.meta.url),
    fine: new URL('./regular-matte-fine.bin', import.meta.url), overview: new URL('./regular-sky-overview.bin', import.meta.url) },
  'ng-plus': { matte: new URL('./ng-plus-matte.bin', import.meta.url),
    fine: new URL('./ng-plus-matte-fine.bin', import.meta.url), overview: new URL('./ng-plus-sky-overview.bin', import.meta.url) },
  'nightmare': { matte: new URL('./nightmare-matte.bin', import.meta.url),
    fine: new URL('./nightmare-matte-fine.bin', import.meta.url), overview: new URL('./nightmare-sky-overview.bin', import.meta.url) },
};
const artwork = asset(new URL('./sky-art.bin', import.meta.url));
void artwork.catch(() => {});
let mode: SkyMode;
let matte: Promise<SkyMatte>;

function paintedCanvas(rgba: Uint8ClampedArray, width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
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
  const blob = await (await asset(url, 3000, 'force-cache')).blob();
  const image = await decodeOverview(blob);
  void bakedImages.put(key, blob, null, undefined, owner);
  return image;
}

let paint: Awaited<ReturnType<typeof painterFromArchive>>;
const cache = import.meta.env.PROD && typeof indexedDB !== 'undefined' ? new SkyTileCache() : undefined;
let cachePrefix: string;
let weather: Promise<ReturnType<typeof weatherRuntime>> | undefined;
self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.type === 'weather-init') {
      weather = import('./weather-runtime').then(module => module.weatherRuntime(data, matte,
        reply => self.postMessage(reply, { transfer: reply.bitmap ? [reply.bitmap] : [] })));
      await weather;
      return;
    }
    if (data.type === 'weather-stop') { (await weather)?.stop(data.id, data.keepView); return; }
    if (data.type === 'weather-presented') { (await weather)?.presented(data.frame); return; }
    if (data.type === 'weather-camera') { (await weather)?.setCamera(data.id, data.camera, data.fading); return; }
    if (data.type === 'weather-foreground') { await (await weather)?.setForeground(data); return; }
    if (data.type === 'weather-view') { await (await weather)?.setView(data); return; }
    if (data.type === 'prime') {
      mode = data.mode;
      const files = assets[mode];
      matte = unpack(files.matte).then(bytes => new SkyMatte(bytes, () => unpack(files.fine)));
      void matte.catch(() => {}); // Report initialization failures after start.
      return;
    }
    if (data.type === 'start') {
      const { seed, ngPlus, startedAt } = data.setup;
      // The built worker URL fingerprints the painter, artwork and matte.
      cachePrefix = [self.location.pathname, mode, seed, ngPlus, Math.floor(startedAt / 3600000)].join('/');
      const state = startingSky(seed, ngPlus, new Date(startedAt));
      const painter = artwork.then(response => painterFromArchive(response, state, [], mode));
      const localOverview = async () => {
        const [capture, draw] = await Promise.all([unpack(assets[mode].overview), painter]);
        const pixels = paintSkyOverview(new Uint8Array(capture), draw);
        return paintedCanvas(pixels, skyOverviewRect.width, skyOverviewRect.height).transferToImageBitmap();
      };
      const overview = data.overviewUrl ? bakedOverview(data.overviewUrl, seed).catch(localOverview) : localOverview();
      await Promise.all([
        overview.then(image => self.postMessage({ overview: image }, { transfer: [image] })),
        Promise.all([painter, matte]).then(([draw]) => {
          paint = draw;
          self.postMessage({ ready: true, rain: state.precipitation });
        }),
      ]);
      return;
    }
    const { rect, id } = data;
    const key = [cachePrefix, rect.x, rect.y, rect.step, rect.width, rect.height].join('/');
    let image = await cache?.read(key);
    if (image === undefined) {
      const alpha = await (await matte).raster(rect);
      const canvas = alpha ? paintedCanvas(paint(rect, alpha), rect.width, rect.height) : undefined;
      void cache?.remember(key, canvas);
      image = canvas?.transferToImageBitmap() ?? null;
    }
    if (image) self.postMessage({ id, bitmap: image }, { transfer: [image] });
    else self.postMessage({ id });
  } catch (error) {
    if (data.type === 'weather-init' || data.type === 'weather-view' || data.type === 'weather-camera' ||
        data.type === 'weather-foreground' || data.type === 'weather-stop' || data.type === 'weather-presented') {
      self.postMessage({ weather: 'unavailable', id: 'id' in data ? data.id : 0 });
      return;
    }
    self.postMessage({ id: data.type === 'paint' ? data.id : undefined, error: String(error) });
  }
};
