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
  takeRegion(): Promise<{ plan: ViewPlan; image: ImageBitmap } | undefined>;
  close(): void;
}>();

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
export async function readTerrainView(key: string, plan: ViewPlan, viewer?: object): Promise<ImageBitmap | undefined> {
  const opening = viewer && pending.get(viewer);
  if (opening?.key === key) return opening.take(plan);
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

/** Hand off the actual stored rectangle even if a wheel event already changed
 * the camera. The drawing layer always anchors it to its original world grid. */
export async function takeSavedTerrainRegion(key: string, viewer: object) {
  const opening = pending.get(viewer);
  if (opening?.key === key) return opening.takeRegion();
  const stored = await frames.get(keyFor(key));
  if (stored) {
    const image = await decode(stored.blob, stored.meta);
    if (image) return { plan: stored.meta, image };
  }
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
    // OSD wraps the canvas in a viewport-sized div. Both elements must let
    // the map underneath receive pointer input while this snapshot is shown.
    overlay.parentElement?.style.setProperty('pointer-events', 'none');
    performance.mark('noitamap.generated-view.restored');
    return p;
  })().catch(() => { close(); return undefined; });
  pending.set(osd, { key, close, async takeRegion() {
    const plan = await ready;
    if (!plan || closed || !bitmap) return;
    const image = bitmap;
    bitmap = undefined;
    return { plan, image };
  }, async take(plan) {
    const p = await ready;
    if (!p || closed || !bitmap) return;
    if (!sameGrid(p, plan)) {
      const crop = cropGrid(p, plan);
      if (crop) return createImageBitmap(bitmap, crop.x, crop.y, plan.pixelWidth, plan.pixelHeight);
      return;
    }
    const image = bitmap;
    bitmap = undefined;
    return image;
  } });
  return !!(await ready);
}
