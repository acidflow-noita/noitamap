import { MapImageCache } from './map-image-cache';
import { telescopeCacheKey } from './cache-identity';
import { TELESCOPE_VERSION } from './telescope-cache-version';
import { terrainTransitionScale } from '../osd-pixel-rendering';
import type { InstantTerrainViewportPlan } from './instant-terrain-viewport';

declare const OpenSeadragon: any;
const frames = new MapImageCache<InstantTerrainViewportPlan>('noitamap-generated-views-v1', 16 * 1024 * 1024);
const keyFor = (seed: string) => 'world-pixels-v2/' + TELESCOPE_VERSION + '/' + telescopeCacheKey(seed);
type ViewPlan = InstantTerrainViewportPlan;
const pending = new WeakMap<object, {
  key: string;
  take(plan: ViewPlan): Promise<ImageBitmap | undefined>;
  takeRegion(): Promise<{ plan: ViewPlan; image: HTMLImageElement } | undefined>;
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
  let closed = false, claimed = false;
  let overlay: HTMLImageElement | undefined, objectURL: string | undefined;
  let storedScale = 1;
  const updateVisibility = () => {
    if (overlay) overlay.style.visibility = storedScale === 1 || storedScale <= terrainTransitionScale(osd.viewport) ? 'visible' : 'hidden';
  };
  const close = () => {
    if (closed) return;
    closed = true;
    if (overlay) osd.removeOverlay(overlay);
    overlay = undefined;
    if (objectURL) URL.revokeObjectURL(objectURL);
    osd.removeHandler('before-destroy', close);
    osd.removeHandler('map-change-start', close);
    osd.removeHandler('viewport-change', updateVisibility);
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
    // Firefox can block input copying a full saved viewport into Canvas2D.
    // Let the browser present the decoded PNG directly, then hand that same
    // image to the terrain layer for drawing at the native camera position.
    const image = new Image();
    image.decoding = 'async';
    image.draggable = false;
    image.alt = '';
    image.setAttribute('aria-hidden', 'true');
    image.style.pointerEvents = 'none'; image.style.imageRendering = 'pixelated';
    objectURL = URL.createObjectURL(stored.blob);
    image.src = objectURL;
    await image.decode();
    if (closed) return;
    if (image.naturalWidth !== p.pixelWidth || image.naturalHeight !== p.pixelHeight) {
      close();
      return;
    }
    overlay = image;
    storedScale = p.scale;
    updateVisibility();
    osd.addHandler('viewport-change', updateVisibility);
    osd.addOverlay({ element: overlay, location: new OpenSeadragon.Rect(p.x, p.y, p.width, p.height), checkResize: false });
    // OSD wraps the image in a viewport-sized div. Both elements must let
    // the map underneath receive pointer input while this snapshot is shown.
    overlay.parentElement?.style.setProperty('pointer-events', 'none');
    if (overlay.style.visibility === 'visible') performance.mark('noitamap.generated-view.restored');
    return p;
  })().catch(() => { close(); return undefined; });
  pending.set(osd, { key, close, async takeRegion() {
    const plan = await ready;
    if (!plan || closed || claimed || !overlay) return;
    claimed = true;
    return { plan, image: overlay };
  }, async take(plan) {
    const stored = await ready;
    if (!stored || closed || claimed || !overlay) return;
    const full = sameGrid(stored, plan);
    const crop = full ? undefined : cropGrid(stored, plan);
    if (!full && !crop) return;
    if (full) claimed = true;
    const image = crop
      ? await createImageBitmap(overlay, crop.x, crop.y, plan.pixelWidth, plan.pixelHeight)
      : await createImageBitmap(overlay);
    if (closed) { image.close(); return; }
    return image;
  } });
  return !!(await ready) && overlay?.style.visibility === 'visible';
}
