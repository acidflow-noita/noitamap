import { painterFromArchive } from './art';
import { SkyMatte, type MatteRect } from './matte';
import { paintSkyOverview, skyOverviewRect } from './overview';
import { startingSky } from './start-state';

export interface SkySetup {
  seed: number;
  ngPlus: number;
  startedAt: number;
}
type Request =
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

// Start the two shared downloads while the opener resolves the seed and bake.
const matte = unpack(new URL('./regular-matte.bin', import.meta.url)).then(bytes =>
  new SkyMatte(bytes, () => unpack(new URL('./regular-matte-fine.bin', import.meta.url))));
const artwork = asset(new URL('./sky-art.bin', import.meta.url));
const resources = Promise.all([matte, artwork]);
void resources.catch(() => {}); // Report setup errors when the seed arrives.

function bitmap(rgba: Uint8ClampedArray, width: number, height: number) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw Error('Sky canvas unavailable');
  ctx.putImageData(new ImageData(rgba as Uint8ClampedArray<ArrayBuffer>, width, height), 0, 0);
  return canvas.transferToImageBitmap();
}

async function bakedOverview(url: string) {
  const image = await createImageBitmap(await (await asset(url, 3000, 'force-cache')).blob());
  if (image.width === skyOverviewRect.width && image.height === skyOverviewRect.height) return image;
  image.close();
  throw Error('Invalid baked sky overview dimensions');
}

let paint: Awaited<ReturnType<typeof painterFromArchive>>;
self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.type === 'start') {
      const { seed, ngPlus, startedAt } = data.setup;
      const painter = artwork.then(response => painterFromArchive(response, startingSky(seed, ngPlus, new Date(startedAt))));
      const localOverview = async () => {
        const [capture, draw] = await Promise.all([unpack(new URL('./regular-sky-overview.bin', import.meta.url)), painter]);
        const pixels = paintSkyOverview(new Uint8Array(capture), draw);
        return bitmap(pixels, skyOverviewRect.width, skyOverviewRect.height);
      };
      const overview = data.overviewUrl ? bakedOverview(data.overviewUrl).catch(localOverview) : localOverview();
      await Promise.all([
        overview.then(image => self.postMessage({ overview: image }, { transfer: [image] })),
        Promise.all([painter, matte]).then(([draw]) => { paint = draw; self.postMessage({ ready: true }); }),
      ]);
      return;
    }
    const alpha = await (await matte).raster(data.rect);
    if (!alpha) { self.postMessage({ id: data.id }); return; }
    const image = bitmap(paint(data.rect, alpha), data.rect.width, data.rect.height);
    self.postMessage({ id: data.id, bitmap: image }, { transfer: [image] });
  } catch (error) {
    self.postMessage({ id: data.type === 'paint' ? data.id : undefined, error: String(error) });
  }
};
