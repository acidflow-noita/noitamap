import { isSkipCreatures } from '../skip-creatures';
import { materialPreview, settleMaterials } from '../liquids/simulation/mode';
import { materialsReadyForSnapshot } from '../liquids';
import { portalLinking } from '../portals/startup';
import { isSpoilerFree } from '../spoiler-free';
import { MapImageCache } from './map-image-cache';
import { useParallelPipeline } from './parallel-pipeline';
import { touchTerrainBudget } from './terrain-frame-cache';
import { coverDailyCanvas } from './transition-backdrop';
import type { BakedDziProbeOk } from './baked-dzi-loader';
import type { MapSurfaces } from './terrain-display';

export function openingKey(world: string) {
  const query = new URLSearchParams(window.location.search);
  // Earlier snapshots show full-strength edge stamps on downsampled terrain.
  return JSON.stringify([world, 'edges-v4', isSkipCreatures(), isSpoilerFree(),
    query.get('sun'), query.get('weatherAt'), settleMaterials]);
}

// Firefox on Windows links the full terrain shader again on each reload.
// Only these sessions spend additional storage on oversize displays.
export function canRestoreOpeningTerrain() {
  return /Windows.*Firefox\//.test(globalThis.navigator?.userAgent ?? '');
}

type Plane = { width: number; height: number; bytes: number };
interface Snapshot {
  planes: Plane[];
  grid?: { x: number; y: number; scale: number };
  transform: string;
  clip: string;
  smoothing: string;
}

const budget = 12 * 1024 * 1024;
type PublishedView = { daily: true; width: number; height: number };
const cache = new MapImageCache<Snapshot | PublishedView>('noitamap-opening-camera', budget);
type Opening = {
  close: () => void;
  world: string;
  key: string;
  terrain?: { image: HTMLImageElement | HTMLCanvasElement; grid: NonNullable<Snapshot['grid']> };
};
const opening = new WeakMap<object, Opening>();
// A successful F5 can finish presenting before the live saver attaches.
// Carry only the verified camera identity across that handoff.
const restored = new WeakMap<AbortSignal, { key: string; saved: number }>();
// Keep just the key when layout invalidates a decoded image. The old
// layers and object URLs are released immediately, even during a pan.
const shifted = new WeakMap<object, string>();
const maxPixels = 7 * 1024 * 1024;
// A 1440p view needs two screen-sized images and the native terrain
// plane. Allow up to 40 MiB decoded on capable desktops, retaining the
// individual terrain limit and the 12 MiB compressed storage budget.
function viewPixelLimit() {
  return useParallelPipeline() ? 10 * 1024 * 1024 : maxPixels;
}
const projectionEvents = ['pan', 'zoom', 'resize', 'viewport-change'];
const invalidateEvents = ['rotate', 'flip', 'map-source-version-change'];
const cameraEvents = [...projectionEvents, ...invalidateEvents];
const retireEvents = ['map-change-start', 'before-destroy'];

// The projection belongs to one physical viewport. Never stretch it to a
// different route, position, pixel density, rotation or static publication.
function cameraKey(osd: any, world: string, checkTarget = false) {
  // A settling preview can change after the camera comes to rest. Never
  // persist those pixels or substitute a regular snapshot for the preview.
  if (materialPreview) return;
  const vp = osd.viewport, canvas = osd.drawer?.canvas;
  if (!world || !vp?.getCenter || !canvas?.width || !canvas.height) return;
  const center = vp.getCenter(true), size = vp.getContainerSize();
  // OSD can report animation as static tiles blend on F5. That makes
  // the underlying canvas unsuitable for saving, but the saved camera
  // is still exact when the current and target projections agree.
  if (checkTarget || osd.isAnimating?.()) {
    const target = vp.getCenter(false);
    if (!target || center.x !== target.x || center.y !== target.y ||
        vp.getZoom(true) !== vp.getZoom(false) || vp.getRotation?.(true) !== vp.getRotation?.(false)) return;
  }
  const values = [center.x, center.y, vp.getZoom(true), vp.getRotation?.(true) ?? 0,
    size.x, size.y, canvas.width, canvas.height];
  if (!values.every(Number.isFinite) || size.x <= 0 || size.y <= 0) return;
  const versions: string[][] = [];
  for (let i = 0; i < osd.world.getItemCount(); i++) {
    const src = osd.world.getItemAt(i).source;
    if (typeof src?.tilesUrl === 'string') versions.push([src.tilesUrl, src.queryParams ?? '']);
  }
  if (!versions.length) return;
  return JSON.stringify([import.meta.url, world, values, !!vp.getFlip?.(), versions, Math.floor(Date.now() / 3600000)]);
}

export function clearOpeningCamera(viewer: any) {
  const osd = viewer.viewer ?? viewer;
  shifted.delete(osd);
  opening.get(osd)?.close();
}

/** A decoded terrain plane belongs to the exact camera that produced it.
 * The caller still has to wait for the live world's scene and marker layers
 * and verify the sampling grid when the drawer actually adopts it. */
export function openingTerrain(viewer: any, world: string) {
  const osd = viewer.viewer ?? viewer, entry = opening.get(osd);
  if (!entry?.terrain || entry.world !== world) return;
  return terrainPlane(entry.terrain, () => opening.get(osd) === entry && entry.key === cameraKey(osd, world));
}

function terrainPlane(terrain: NonNullable<Opening['terrain']>, current: () => boolean) {
  const { image, grid: { x, y, scale } } = terrain;
  const pixelWidth = 'naturalWidth' in image ? image.naturalWidth : image.width;
  const pixelHeight = 'naturalHeight' in image ? image.naturalHeight : image.height;
  const width = pixelWidth * scale, height = pixelHeight * scale;
  if (![x, y, scale, pixelWidth, pixelHeight, x + width, y + height].every(Number.isSafeInteger)
    || scale < 1 || pixelWidth < 1 || pixelHeight < 1 || x % scale || y % scale) return;
  return {
    image, plan: { x, y, scale, pixelWidth, pixelHeight, width, height },
    current,
  };
}

function valid(snapshot: Snapshot, bytes: number, target: HTMLCanvasElement) {
  if (!snapshot || !Array.isArray(snapshot.planes) ||
      !(snapshot.planes.length === 3 || (snapshot.planes.length === 1 && snapshot.grid && canRestoreOpeningTerrain())) ||
      !/^matrix\([-0-9e+., ]+\)$/.test(snapshot.transform) ||
      (snapshot.clip && !/^inset\([0-9.e+px ]+\)$/.test(snapshot.clip)) ||
      !['auto', 'pixelated'].includes(snapshot.smoothing)) return false;
  let size = 0, pixels = 0;
  for (const [index, plane] of snapshot.planes.entries()) {
    if (![plane.width, plane.height, plane.bytes].every(n => Number.isSafeInteger(n) && n > 0)) return false;
    if (snapshot.planes.length === 3 && index !== 1 && (plane.width !== target.width || plane.height !== target.height)) return false;
    size += plane.bytes;
    pixels += plane.width * plane.height;
  }
  const terrain = snapshot.planes[snapshot.planes.length === 3 ? 1 : 0];
  return terrain.width * terrain.height <= maxPixels && pixels <= viewPixelLimit() && size === bytes && bytes <= budget;
}

/** An IMG can use a different minification filter. Reuse the
 * display canvas's WebGL path for that layer when the view is downsampled.
 * The PNG is already shaded and clipped. This is just a framebuffer copy. */
function displayTerrain(image: HTMLImageElement) {
  if (typeof WebGL2RenderingContext === 'undefined') return;
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.style.cssText = image.style.cssText;
  const gl = canvas.getContext('webgl2', { antialias: false, depth: false, stencil: false,
    preserveDrawingBuffer: true, premultipliedAlpha: true, powerPreference: 'high-performance' });
  if (!gl || gl.drawingBufferWidth !== canvas.width || gl.drawingBufferHeight !== canvas.height) return;
  const texture = gl.createTexture(), fb = gl.createFramebuffer();
  try {
    if (!texture || !fb) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    if (canRestoreOpeningTerrain()) {
      // Firefox's direct PNG upload rounds premultiplied channels down.
      // A native 2D copy preserves the original values, including liquids
      // with alpha 128, before the framebuffer is scaled by the compositor.
      const copy = document.createElement('canvas');
      copy.width = canvas.width;
      copy.height = canvas.height;
      try {
        const context = copy.getContext('2d', { willReadFrequently: true });
        if (!context) return;
        context.drawImage(image, 0, 0);
        if (context.isContextLost?.()) return;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, copy);
      } finally { copy.width = copy.height = 1; }
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    if (gl.checkFramebufferStatus(gl.READ_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) return;
    const { width, height } = canvas;
    gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    if (gl.getError() !== gl.NO_ERROR || gl.isContextLost()) return;
    return canvas;
  } finally {
    gl.deleteFramebuffer(fb); gl.deleteTexture(texture);
  }
}

function decodeCamera(key: string, target: HTMLCanvasElement, terrainOnly = false) {
  const urls: string[] = [];
  let closed = false;
  const cancel = () => {
    if (closed) return;
    closed = true;
    for (const url of urls) URL.revokeObjectURL(url);
  };
  const images = (async () => {
    const entry = await cache.get(key);
    if (closed || !entry || !entry.meta || 'daily' in entry.meta || !valid(entry.meta, entry.blob.size, target)) return;
    const { planes, transform, clip, smoothing } = entry.meta;
    if (terrainOnly && (smoothing !== 'pixelated' || !entry.meta.grid)) return;
    const centerOnly = terrainOnly && planes.length === 3;
    const selected = centerOnly ? [planes[1]] : planes;
    let offset = centerOnly ? planes[0].bytes : 0;
    const images = await Promise.all(selected.map(async ({ bytes, width, height }, index) => {
      const part = entry.blob.slice(offset, offset + bytes, 'image/png');
      offset += bytes;
      const image = new Image();
      image.draggable = false;
      image.decoding = 'async';
      image.alt = '';
      image.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none;transform-origin:0 0;';
      if (selected.length === 1 || index === 1) {
        image.style.transform = transform;
        image.style.clipPath = clip;
        image.style.imageRendering = smoothing;
      } else { image.style.width = '100%'; image.style.height = '100%'; }
      image.src = URL.createObjectURL(part);
      urls.push(image.src);
      await image.decode();
      if (image.naturalWidth !== width || image.naturalHeight !== height) throw Error('Invalid opening image dimensions');
      return image;
    }));
    return { images, grid: entry.meta.grid, saved: entry.saved };
  })().catch(() => { cancel(); return undefined; });
  return { key, images, cancel };
}

const waiting = new WeakMap<object, ReturnType<typeof decodeCamera> & { detach(): void }>();

/** Begin decoding in the previous tab's exact projection. The verified
 * cache header remains the only path to showing those pixels. */
export function primeOpeningCamera(viewer: any, world: string) {
  const osd = viewer.viewer ?? viewer;
  if (!osd.canvas?.insertBefore || typeof indexedDB === 'undefined') return;
  const key = cameraKey(osd, world);
  if (!key) return;
  const old = waiting.get(osd);
  if (old?.key === key) return;
  if (old) { old.detach(); old.cancel(); }
  const prepared = decodeCamera(key, osd.drawer.canvas);
  const detach = () => {
    clearTimeout(timeout);
    osd.removeHandler('before-destroy', discard);
    waiting.delete(osd);
  };
  const discard = () => { detach(); prepared.cancel(); };
  const timeout = setTimeout(discard, 5000);
  osd.addHandler('before-destroy', discard);
  waiting.set(osd, { ...prepared, detach });
}

/** A preview alone never signals readiness. Its middle layer can be reused
 * by the live drawer once that drawer can present the complete map. */
export async function showOpeningCamera(viewer: any, world: string, signal: AbortSignal,
  pendingLink?: () => Promise<void> | undefined) {
  const osd = viewer.viewer ?? viewer;
  if (signal.aborted || !osd.canvas?.insertBefore || typeof indexedDB === 'undefined') return;
  clearOpeningCamera(viewer);
  const key = cameraKey(osd, world);
  if (!key) return;
  const primed = waiting.get(osd);
  primed?.detach();
  if (primed && primed.key !== key) primed.cancel();
  const prepared = primed?.key === key ? primed : decodeCamera(key, osd.drawer.canvas);
  let closed = false, container: HTMLDivElement | undefined;
  let releasePlane: (() => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    opening.delete(osd);
    container?.remove();
    prepared.cancel();
    releasePlane?.();
    for (const name of projectionEvents) osd.removeHandler(name, checkCamera);
    for (const name of [...invalidateEvents, ...retireEvents]) osd.removeHandler(name, close);
    signal.removeEventListener('abort', close);
  };
  // OSD's first layout can emit resize, pan, zoom and viewport-change
  // for the same projection, even after the saved image has been mounted.
  // Check the target too. A real pan can start before isAnimating is true.
  const checkCamera = () => {
    if (!closed && key !== cameraKey(osd, world, true)) {
      if (canRestoreOpeningTerrain()) shifted.set(osd, key);
      close();
    }
  };
  const entry: Opening = { close, world, key };
  opening.set(osd, entry);
  signal.addEventListener('abort', close, { once: true });
  for (const name of projectionEvents) osd.addHandler(name, checkCamera);
  for (const name of [...invalidateEvents, ...retireEvents]) osd.addHandler(name, close);
  try {
    const decoded = await prepared.images;
    if (!decoded) return close();
    const { images, grid } = decoded;
    const terrain = images.length === 3 ? images[1] : images[0];
    const needsSurface = terrain.style.imageRendering === 'auto';
    const pending = needsSurface && pendingLink?.();
    if (pending && !closed) await pending;
    checkCamera();
    if (closed) return;
    const surface = needsSurface ? displayTerrain(terrain) : undefined;
    if (needsSurface && !surface) return close();
    surface?.addEventListener('webglcontextlost', close, { once: true });
    if (grid) entry.terrain = { image: surface ?? terrain, grid };
    // A single plane must only be drawn by the current world's layer stack.
    if (images.length === 3) {
      container = document.createElement('div');
      container.setAttribute('aria-hidden', 'true');
      container.style.cssText = 'position:absolute;inset:0;overflow:hidden;pointer-events:none;';
      container.append(images[0], surface ?? terrain, images[2]);
      osd.canvas.insertBefore(container, osd.overlaysContainer ?? null);
      restored.set(signal, { key, saved: decoded.saved });
      performance.mark?.('noitamap.generated-view.restored');
    }
    if (surface && !container && grid) {
      // At large resolutions the terrain is stored alone. The drawer
      // adopts it during a real draw, then clears this opening. Navigation,
      // cancellation and context loss also run close() and release the wait.
      return { mounted: new Promise<boolean>(resolve => {
        releasePlane = () => resolve(surface.isConnected);
      }) };
    }
    return !!surface && !!container;
  } catch { close(); }
}

/** The initial projection can change during layout before the room layers
 * attach. Recheck one exact, native-scale plane then, without presenting
 * stale layers, opening another GL context or waiting on the live path. */
export async function recoverOpeningTerrain(viewer: any, world: string, signal: AbortSignal) {
  const osd = viewer.viewer ?? viewer;
  const key = shifted.get(osd);
  if (!key) return;
  shifted.delete(osd);
  if (signal.aborted || opening.has(osd) || waiting.has(osd) || key !== cameraKey(osd, world, true) ||
      !(osd.viewport.getZoom(true) * osd.drawer.canvas.width >= 1)) return;
  const current = () => !signal.aborted && !opening.has(osd) && key === cameraKey(osd, world, true);
  const decoded = decodeCamera(key, osd.drawer.canvas, true);
  signal.addEventListener('abort', decoded.cancel, { once: true });
  try {
    const result = await decoded.images;
    if (!result?.grid || !current()) return;
    const plane = terrainPlane({ image: result.images[0], grid: result.grid }, current);
    if (plane) performance.mark?.('noitamap.camera.recovered');
    return plane;
  } finally {
    signal.removeEventListener('abort', decoded.cancel);
    decoded.cancel();
  }
}

function png(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(value => value ? resolve(value) : reject(Error('Camera encoding unavailable')), 'image/png');
  });
}

/** Store each layer on its original grid, so a browser uses exactly the
 * same CSS transform on F5. Only the last settled position is captured.
 * All three image snapshots start in the same task and commit together. */
export function saveOpeningCamera(viewer: any, world: string, signal: AbortSignal, surfaces: () => MapSurfaces | undefined) {
  const osd = viewer.viewer ?? viewer;
  // Avoid three simultaneous GPU readbacks and PNG encoders just after a
  // pinch. The generated world and the separate Daily cache stay available.
  if (signal.aborted || touchTerrainBudget() || !osd.canvas?.insertBefore || typeof indexedDB === 'undefined') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let dead = false, saving = false, retry = false, last: string | undefined;
  // A return to an exact position used to read back all three canvases
  // again. Remember only keys and timestamps from this live world.
  const recent = new Map<string, number>();
  const shown = restored.get(signal);
  if (shown) {
    recent.set(shown.key, shown.saved);
    restored.delete(signal);
  }
  let awaitingFrame = false;
  const onFrame = () => {
    osd.removeHandler('update-viewport', onFrame);
    awaitingFrame = false;
    if (!dead) queue();
  };
  const dispose = () => {
    if (dead) return;
    dead = true;
    if (awaitingFrame) osd.removeHandler('update-viewport', onFrame);
    document.removeEventListener('visibilitychange', queue);
    clearTimeout(timer);
    signal.removeEventListener('abort', dispose);
    for (const name of retireEvents) osd.removeHandler(name, dispose);
    for (const name of events) osd.removeHandler(name, queue);
  };
  async function save() {
    if (dead || document.hidden || osd.isAnimating?.() || !materialsReadyForSnapshot()) return;
    if (portalLinking(osd)) { queue(); return; }
    if (saving) { retry = true; return; }
    const key = cameraKey(osd, world);
    if (!key || key === last) return;
    const prior = recent.get(key);
    if (prior !== undefined) {
      // Confirm it survived eviction or a write from another tab. Read
      // the current surfaces only after the asynchronous check.
      const entry = await cache.get(key);
      if (dead || document.hidden || osd.isAnimating?.() || key !== cameraKey(osd, world) ||
          !materialsReadyForSnapshot()) return;
      if (entry?.key === key && entry.saved === prior && entry.blob instanceof Blob &&
          entry.meta && typeof entry.meta === 'object' && !('daily' in entry.meta) &&
          valid(entry.meta, entry.blob.size, osd.drawer.canvas)) {
        last = key;
        return;
      }
      if (saving || portalLinking(osd)) { queue(); return; }
      recent.delete(key);
    }
    const live = surfaces();
    if (!live || !live.terrain.isConnected || !live.top.isConnected) return;
    const { background, terrain, top } = live;
    const p = live.plan;
    const grid = p && p.pixelWidth === terrain.width && p.pixelHeight === terrain.height
      ? { x: p.x, y: p.y, scale: p.scale } : undefined;
    if ((terrain.style.opacity && terrain.style.opacity !== '1') || terrain.width * terrain.height > maxPixels) return;
    let layers = [background, terrain, top];
    if (layers.reduce((sum, c) => sum + c.width * c.height, 0) > viewPixelLimit()) {
      // When the full view exceeds our budget, keep the native grid.
      if (!grid || !canRestoreOpeningTerrain()) return;
      layers = [terrain];
    }
    if (osd.staticBackgroundResidency?.cameraReady() === false) return;
    for (let i = 0; i < osd.world.getItemCount(); i++) {
      const item = osd.world.getItemAt(i);
      if ((item.source?.__seededSkyDetail && item.opacity === 0) ||
          (item.source?.__drawViewport && item.opacity !== 1) ||
          item.source?.__sceneFrameReady?.(top.width, top.height) === false) {
        // Sky, terrain and room layers can finish without a tile event.
        // Only retry after an actual paint, even if the camera is idle.
        if (!awaitingFrame) {
          awaitingFrame = true;
          osd.addHandler('update-viewport', onFrame);
        }
        return;
      }
    }
    saving = true;
    try {
      const saved = Date.now(), planes = layers.map(c => ({ width: c.width, height: c.height, bytes: 0 }));
      const meta = { planes, grid, transform: live.transform, clip: terrain.style.clipPath, smoothing: terrain.style.imageRendering };
      const images = await Promise.all(layers.map(png));
      if (dead || osd.isAnimating?.() || key !== cameraKey(osd, world) || !materialsReadyForSnapshot()) return;
      images.forEach((image, i) => planes[i].bytes = image.size);
      let blob = new Blob(images);
      if (blob.size > budget && images.length === 3 && grid && canRestoreOpeningTerrain()) {
        meta.planes = [planes[1]];
        blob = images[1];
      }
      if (!valid(meta, blob.size, top)) return;
      last = key;
      await cache.put(key, blob, meta, saved);
      if (recent.size >= 8) recent.delete(recent.keys().next().value!);
      recent.set(key, saved);
    } catch { /* Cross-origin restrictions and storage failures cannot affect a live frame. */ }
    finally { saving = false; if (retry) { retry = false; queue(); } }
  }
  function queue() {
    clearTimeout(timer);
    timer = setTimeout(() => { void save().catch(() => {}); }, 180);
  }
  const events = [...cameraEvents, 'animation-finish', 'tile-loaded', 'terrain-frame-ready', 'material-mask-ready'];
  document.addEventListener('visibilitychange', queue);
  signal.addEventListener('abort', dispose, { once: true });
  for (const name of retireEvents) osd.addHandler(name, dispose);
  for (const name of events) osd.addHandler(name, queue);
  queue();
}

// Only the three static captures, their three published overlays and both
// sky layers belong in a saved Daily. Extra artwork can depend on the save.
function dailyFrameState(osd: any) {
  const count = osd.world.getItemCount();
  if (count > 8) return 'incompatible';
  let ready = count === 8;
  let background = 0, baked = 0, sky = 0, light = 0;
  for (let i = 0; i < count; i++) {
    const layer = osd.world.getItemAt(i), src = layer.source;
    if (src.__staticBackground) background++;
    else if (src.__bakedDzi) baked++;
    else if (src.__seededSkyDetail) {
      light++;
      if (layer.opacity !== 1 || !src.__completeSky?.()) ready = false;
    } else if (src.__seededSkyOverview) sky++;
    else return 'incompatible';
    if ((!src.__seededSkyDetail && layer.opacity !== 1) || src.__drawViewport || layer._croppingPolygons ||
        layer.getClip?.() || layer.getFlip?.() || layer.getRotation?.(true)) return 'incompatible';
    if (ready && layer.getDrawArea() && (!layer.getFullyLoaded() || !layer.lastDrawn?.length ||
        !layer.lastDrawn.every(({ tile }: any) => tile.loaded && !tile.processing && tile.opacity === 1))) ready = false;
  }
  if (background > 3 || baked > 3 || sky > 1 || light > 1) return 'incompatible';
  const residency = osd.staticBackgroundResidency;
  return ready && residency?.images === 6 && residency.cameraComplete(true) ? 'ready' : 'loading';
}

/** One lossless image of a verified, stationary Daily. Keep it separate
 * from live terrain planes. The actual renderer still owns readiness. */
export function openDailyView(viewer: any, publication: string, bake: BakedDziProbeOk, signal: AbortSignal) {
  const osd = viewer.viewer ?? viewer, drawer = osd.drawer, canvas = drawer?.canvas;
  if (!useParallelPipeline() || signal.aborted || document.hidden || typeof indexedDB === 'undefined' ||
      !viewer.confirmedBackground || !canvas?.toBlob || !osd.canvas?.insertBefore ||
      drawer.getType?.() !== 'canvas' || drawer.drawRaster || bake.prefix !== 'daily' ||
      !bake.fullPixelsBaked || !bake.decorationsBaked || !bake.skyStartedAt || bake.placements.length !== 3 ||
      !bake.placements.every((p, i) => p.pw === i - 1 && !p.pvt && p.neutralMoons && p.publication && p.tileIndex &&
        !p.legacyScaleStones && !p.legacyStatueCenters && !p.legacyCrystalGhosts?.length)) return;

  const identity = JSON.stringify([publication, bake.skyStartedAt, bake.skyOverviewUrl,
    bake.placements.map(p => [p.publication, p.tileIndex!.sha256, p.x, p.y, p.width])]);
  const world = openingKey(identity);
  let key: string | undefined, preview: HTMLImageElement | undefined;
  let uncover: (() => void) | undefined;
  let closed = false, verified = false, complete = false;
  const same = () => !closed && !document.hidden && !signal.aborted && world === openingKey(identity) &&
    key === cameraKey(osd, world, true) && !drawer.context?.isContextLost?.();
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    preview?.remove();
    uncover?.();
    signal.removeEventListener('abort', close);
    osd.world.removeHandler('add-item', attach);
    osd.world.removeHandler('remove-item', close);
    osd.removeHandler('update-viewport', drawn);
    for (const name of projectionEvents) osd.removeHandler(name, check);
    for (const name of [...invalidateEvents, ...retireEvents]) osd.removeHandler(name, close);
  }
  function check() { if (key && !same()) close(); }
  async function save() {
    if (!key || !same() || osd.isAnimating?.() || dailyFrameState(osd) !== 'ready') return;
    const saved = Date.now(), { width, height } = canvas;
    const blob = await png(canvas);
    if (same() && blob.type === 'image/png' && blob.size <= budget)
      await cache.put(key, blob, { daily: true, width, height }, saved);
  }
  function drawn() {
    if (!key || closed) return;
    if (!same()) return close();
    const state = dailyFrameState(osd);
    if (state === 'incompatible') return close();
    if (state !== 'ready') return;
    complete = true;
    if (preview) return close();
    if (!verified) return;
    osd.removeHandler('update-viewport', drawn);
    clearTimeout(timer);
    timer = setTimeout(() => void save().catch(() => {}).finally(close), 220);
  }
  async function restore() {
    if (closed) return;
    if (dailyFrameState(osd) === 'incompatible') return close();
    if (key) return;
    // OSD attaches the overlays asynchronously, after publication discovery.
    const layers = Array.from({ length: osd.world.getItemCount() }, (_, i) => osd.world.getItemAt(i).source);
    if (layers.filter(src => src.__bakedDzi && src.queryParams).length !== 3 ||
        layers.filter(src => src.__staticBackground && src.queryParams).length !== 3) return;
    key = cameraKey(osd, world, true);
    if (!key || canvas.width * canvas.height > maxPixels) return close();
    const entry = await cache.get(key);
    if (complete || !same() || !entry || entry.blob.type !== 'image/png' || entry.blob.size > budget ||
        !entry.meta || !('daily' in entry.meta) || entry.meta.width !== canvas.width || entry.meta.height !== canvas.height) return;
    const image = new Image();
    image.draggable = false;
    image.alt = '';
    image.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none';
    const url = URL.createObjectURL(entry.blob);
    try {
      image.src = url;
      await image.decode();
      if (complete || !same() || dailyFrameState(osd) !== 'loading' ||
          image.naturalWidth !== canvas.width || image.naturalHeight !== canvas.height) return;
      osd.canvas.insertBefore(image, osd.overlaysContainer ?? null);
      preview = image;
      uncover = coverDailyCanvas(osd, image);
      performance.mark?.('noitamap.daily-view.restored');
    } finally { URL.revokeObjectURL(url); }
  }
  function attach() { queueMicrotask(() => void restore().catch(close)); }
  let timer = setTimeout(close, 5000);
  signal.addEventListener('abort', close, { once: true });
  for (const name of retireEvents) osd.addHandler(name, close);
  // Do not let provisional background versions validate a previous view.
  void viewer.confirmedBackground.then((confirmed: boolean) => {
    if (closed || !confirmed) return close();
    for (const name of invalidateEvents) osd.addHandler(name, close);
    for (const name of projectionEvents) osd.addHandler(name, check);
    osd.addHandler('update-viewport', drawn);
    osd.world.addHandler('add-item', attach);
    osd.world.addHandler('remove-item', close);
    attach();
  }).catch(close);
  return (confirmed: boolean) => {
    if (!confirmed) return close();
    verified = true;
    if (complete) drawn();
  };
}
