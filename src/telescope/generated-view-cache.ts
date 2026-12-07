import { MapImageCache } from './map-image-cache';
import { telescopeCacheKey } from './cache-identity';
import { TELESCOPE_VERSION } from './telescope-cache-version';
import type { InstantTerrainViewportPlan } from './instant-terrain-viewport';

declare const OpenSeadragon: any;
const frames = new MapImageCache<InstantTerrainViewportPlan>('noitamap-generated-views-v1', 16 * 1024 * 1024);
const keyFor = (seed: string) => 'world-pixels-v2/' + TELESCOPE_VERSION + '/' + telescopeCacheKey(seed);
const pending = new WeakMap<object, () => void>();

/** Only a full-resolution snapshot on the requested seed grid can replace a render. */
export async function readTerrainView(key: string, plan: InstantTerrainViewportPlan): Promise<ImageBitmap | undefined> {
  const stored = await frames.get(keyFor(key));
  if (!stored) return;
  const p = stored.meta;
  if (p.x !== plan.x || p.y !== plan.y || p.scale !== plan.scale
    || p.pixelWidth !== plan.pixelWidth || p.pixelHeight !== plan.pixelHeight) return;
  try {
    const image = await createImageBitmap(stored.blob);
    if (image.width === plan.pixelWidth && image.height === plan.pixelHeight) return image;
    image.close();
  } catch { /* An unreadable optional snapshot falls back to the seed renderer. */ }
}

export function saveTerrainView(key: string, plan: InstantTerrainViewportPlan, image: CanvasImageSource): void {
  const saved = Date.now();
  // Capture the current terrain buffer while it is valid. The GPU can discard it
  // after this paint. Only the original pixel grid can satisfy a reload. The
  // image store bounds the compressed PNG bytes regardless of display size.
  let canvas: HTMLCanvasElement;
  if (image instanceof HTMLCanvasElement) canvas = image;
  else {
    canvas = document.createElement('canvas');
    canvas.width = plan.pixelWidth;
    canvas.height = plan.pixelHeight;
    const context = canvas.getContext('2d')!;
    context.imageSmoothingEnabled = false;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
  }
  const revision = keyFor(key);
  canvas.toBlob(blob => { if (blob) void frames.put(revision, blob, plan, saved); }, 'image/png');
}

export function clearSavedTerrainView(viewer: any): void {
  const osd = viewer.viewer || viewer;
  pending.get(osd)?.();
}

/** Place genuine terrain pixels at their world coordinates. Static artwork,
 * the current sky, player markers and controls have independent lifetimes. */
export async function restoreTerrainView(viewer: any, key: string): Promise<boolean> {
  const osd = viewer.viewer || viewer;
  clearSavedTerrainView(viewer);
  if (!osd.viewport || !osd.addOverlay) return false;
  let closed = false, url: string | undefined, image: HTMLImageElement | undefined;
  const close = () => {
    closed = true;
    if (image) osd.removeOverlay(image);
    if (url) URL.revokeObjectURL(url);
    osd.removeHandler('before-destroy', close);
    osd.removeHandler('map-change-start', close);
    pending.delete(osd);
  };
  pending.set(osd, close);
  osd.addHandler('before-destroy', close);
  osd.addHandler('map-change-start', close);
  try {
    const stored = await frames.get(keyFor(key));
    if (closed || !stored) return false;
    const p = stored.meta, view = osd.viewport.getBounds(true);
    if (view.x + view.width <= p.x || view.x >= p.x + p.width ||
      view.y + view.height <= p.y || view.y >= p.y + p.height) return false;
    const img = new Image();
    img.alt = ''; img.setAttribute('aria-hidden', 'true');
    img.style.pointerEvents = 'none'; img.style.imageRendering = 'pixelated';
    img.src = url = URL.createObjectURL(stored.blob);
    await img.decode();
    if (closed) return false;
    if (img.naturalWidth !== p.pixelWidth || img.naturalHeight !== p.pixelHeight) { close(); return false; }
    image = img;
    osd.addOverlay({ element: img, location: new OpenSeadragon.Rect(p.x, p.y, p.width, p.height), checkResize: false });
    performance.mark('noitamap.generated-view.restored');
    return true;
  } catch { if (!closed) close(); return false; }
}
