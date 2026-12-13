import { MapImageCache } from './map-image-cache';
import { telescopeCacheKey } from './cache-identity';
import { TELESCOPE_VERSION } from './telescope-cache-version';
import type { InstantTerrainViewportPlan } from './instant-terrain-viewport';

const frames = new MapImageCache<InstantTerrainViewportPlan>('noitamap-generated-views-v1', 16 * 1024 * 1024);
const keyFor = (seed: string) => 'world-pixels-v3/' + TELESCOPE_VERSION + '/' + telescopeCacheKey(seed);
type ViewPlan = InstantTerrainViewportPlan;
function sameGrid(a: ViewPlan, b: ViewPlan) {
  return a.x === b.x && a.y === b.y && a.scale === b.scale &&
    a.pixelWidth === b.pixelWidth && a.pixelHeight === b.pixelHeight;
}

function cropGrid(stored: ViewPlan, wanted: ViewPlan) {
  if (stored.scale !== wanted.scale) return;
  const x = (wanted.x - stored.x) / stored.scale, y = (wanted.y - stored.y) / stored.scale;
  if (Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 &&
    x + wanted.pixelWidth <= stored.pixelWidth && y + wanted.pixelHeight <= stored.pixelHeight) return { x, y };
}

async function decode(blob: Blob, plan: ViewPlan): Promise<ImageBitmap | undefined> {
  const image = await createImageBitmap(blob);
  if (image.width === plan.pixelWidth && image.height === plan.pixelHeight) return image;
  image.close();
}

/** Transfer the original decoded pixels to the first matching terrain frame. */
export async function readTerrainView(key: string, plan: ViewPlan): Promise<ImageBitmap | undefined> {
  try {
    const stored = await frames.get(keyFor(key));
    if (!stored) return;
    if (sameGrid(stored.meta, plan)) return await decode(stored.blob, plan);
    const crop = cropGrid(stored.meta, plan);
    if (crop) return await createImageBitmap(stored.blob, crop.x, crop.y, plan.pixelWidth, plan.pixelHeight);
  } catch { /* An unreadable optional snapshot falls back to the seed renderer. */ }
}

/** The viewport owns its live image. Give the encoder an independent handle
 * so navigation and a new seed can retire the displayed frame immediately. */
export function saveTerrainView(key: string, plan: ViewPlan, image: CanvasImageSource): void {
  const saved = Date.now(), revision = keyFor(key);
  if (typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' && typeof createImageBitmap === 'function') {
    void createImageBitmap(image).then(bitmap => {
      let worker: Worker;
      try { worker = new Worker(new URL('./generated-view-encoder.ts', import.meta.url), { type: 'module' }); }
      catch { bitmap.close(); return; }
      const timer = setTimeout(() => worker.terminate(), 30000);
      const finish = () => { clearTimeout(timer); worker.terminate(); };
      worker.onerror = worker.onmessageerror = finish;
      worker.onmessage = ({ data }) => {
        finish();
        if (data instanceof Blob) void frames.put(revision, data, plan, saved);
      };
      try { worker.postMessage(bitmap, [bitmap]); }
      catch { bitmap.close(); finish(); }
    }).catch(() => {});
    return;
  }
  let canvas: HTMLCanvasElement;
  if (image instanceof HTMLCanvasElement) canvas = image;
  else {
    canvas = document.createElement('canvas');
    canvas.width = plan.pixelWidth;
    canvas.height = plan.pixelHeight;
    canvas.getContext('2d')!.drawImage(image, 0, 0);
  }
  canvas.toBlob(blob => { if (blob) void frames.put(revision, blob, plan, saved); }, 'image/png');
}

/** The worker renderer may reuse a partial region inside the terrain
 * pass. A terrain-only PNG must never cover the map as a DOM overlay. */
export async function takeSavedTerrainRegion(key: string) {
  const stored = await frames.get(keyFor(key));
  if (stored) {
    const image = await decode(stored.blob, stored.meta);
    if (image) return { plan: stored.meta, image };
  }
}
