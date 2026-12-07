import { MapImageCache } from './map-image-cache';
import { telescopeCacheKey } from './cache-identity';
import { TELESCOPE_VERSION } from './telescope-cache-version';
import type { InstantTerrainViewportPlan } from './instant-terrain-viewport';

declare const OpenSeadragon: any;
const frames = new MapImageCache<InstantTerrainViewportPlan>('noitamap-generated-views-v1', 16 * 1024 * 1024);
const keyFor = (seed: string) => 'world-pixels-v2/' + TELESCOPE_VERSION + '/' + telescopeCacheKey(seed);
type ViewPlan = InstantTerrainViewportPlan;
const pending = new WeakMap<object, {
  key: string;
  take(plan: ViewPlan): Promise<ImageBitmap | undefined>;
  close(): void;
}>();

function sameGrid(a: ViewPlan, b: ViewPlan) {
  return a.x === b.x && a.y === b.y && a.scale === b.scale &&
    a.pixelWidth === b.pixelWidth && a.pixelHeight === b.pixelHeight;
}

async function decode(blob: Blob, plan: ViewPlan): Promise<ImageBitmap | undefined> {
  const image = await createImageBitmap(blob);
  if (image.width === plan.pixelWidth && image.height === plan.pixelHeight) return image;
  image.close();
}

/** Transfer the original decoded pixels to the first matching terrain frame. */
export async function readTerrainView(key: string, plan: ViewPlan, viewer?: object): Promise<ImageBitmap | undefined> {
  const opening = viewer && pending.get(viewer);
  if (opening?.key === key) return opening.take(plan);
  try {
    const stored = await frames.get(keyFor(key));
    if (stored && sameGrid(stored.meta, plan)) return await decode(stored.blob, plan);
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
  pending.get(osd)?.close();
}

/** Place genuine terrain pixels at their world coordinates. Static artwork,
 * the current sky, player markers and controls have independent lifetimes. */
export async function restoreTerrainView(viewer: any, key: string): Promise<boolean> {
  const osd = viewer.viewer || viewer;
  clearSavedTerrainView(viewer);
  if (!osd.viewport || !osd.addOverlay) return false;
  let closed = false, bitmap: ImageBitmap | undefined, overlay: HTMLCanvasElement | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    if (overlay) {
      osd.removeOverlay(overlay);
      overlay.width = overlay.height = 0;
    }
    bitmap?.close();
    bitmap = undefined;
    osd.removeHandler('before-destroy', close);
    osd.removeHandler('map-change-start', close);
    pending.delete(osd);
  };
  osd.addHandler('before-destroy', close);
  osd.addHandler('map-change-start', close);
  const ready = (async () => {
    const stored = await frames.get(keyFor(key));
    if (closed || !stored) return;
    const p = stored.meta, view = osd.viewport.getBounds(true);
    if (view.x + view.width <= p.x || view.x >= p.x + p.width ||
      view.y + view.height <= p.y || view.y >= p.y + p.height) return;
    const image = await decode(stored.blob, p);
    if (!image) return;
    if (closed) { image.close(); return; }
    bitmap = image;
    overlay = document.createElement('canvas');
    overlay.width = p.pixelWidth; overlay.height = p.pixelHeight;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.style.pointerEvents = 'none'; overlay.style.imageRendering = 'pixelated';
    overlay.getContext('2d')!.drawImage(image, 0, 0);
    osd.addOverlay({ element: overlay, location: new OpenSeadragon.Rect(p.x, p.y, p.width, p.height), checkResize: false });
    performance.mark('noitamap.generated-view.restored');
    return p;
  })().catch(() => { close(); return undefined; });
  pending.set(osd, { key, close, async take(plan) {
    const p = await ready;
    if (!p || closed || !sameGrid(p, plan)) return;
    const image = bitmap;
    bitmap = undefined;
    return image;
  } });
  return !!(await ready);
}
