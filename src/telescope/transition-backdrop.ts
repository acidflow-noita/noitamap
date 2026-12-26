import type { NavigationUnderlay } from './navigation-underlay';
import { beginSceneTransfer } from './settled-scenes';
import { drawBakedFlight } from '../poi-flight';

type Underlay = Pick<NavigationUnderlay, 'draw' | 'visible' | 'destroy'>;
type CreateUnderlay = (drawer: any) => Underlay | undefined;

/** During a seed switch OSD updates the same raster layers repeatedly
 * while invisible scene and terrain layers join the world. Reuse only the
 * pixels already on the drawer's own canvas for stationary frames. */
type Pass = {
  enable: (signal: AbortSignal, create?: CreateUnderlay) => () => void;
  defer: (publish: () => void) => boolean;
};
const installed = new WeakMap<object, Pass>();

export function rasterState(drawer: any, items: any[], update: boolean, lower = false) {
  const { canvas, viewport, context } = drawer;
  if (!canvas.width || !canvas.height || context.isContextLost?.() ||
      viewport.getRotation(true) || viewport.getFlip()) return;
  const size = drawer._calculateCanvasSize();
  if (size.x !== canvas.width || size.y !== canvas.height) return;
  const area = viewport.getBounds(true);
  const state: unknown[] = [canvas.width, canvas.height, area.x, area.y, area.width, area.height,
    viewport.getZoom(true), context.imageSmoothingEnabled];
  let background = false, visibleSky = false;
  for (const item of items) {
    if (item.opacity === 0) continue;
    const src = item.source;
    const entrance = lower && src?.__pixelScenes;
    if (entrance) {
      if (src.waitingForTerrain?.() !== false || !src.canReuseEntrancePixels?.(context, item, viewport)) return;
    } else if (lower && src?.waitingForTerrain) return;
    else if (src?.waitingForTerrain?.()) continue;
    if (!(src?.__staticBackground || src?.__seededSkyDetail || src?.__seededSkyOverview || src?.__biomeBg || entrance) ||
        item.opacity !== 1 || item.getRotation(true) || item.getFlip?.() || item.getClip?.() ||
        item.wrapHorizontal || item.wrapVertical || item.debugMode || item.blendTime) return;
    const visible = !!item.getDrawArea();
    if (visible && !item.getFullyLoaded()) return;
    if (src.__biomeBg || entrance) {
      // Both direct layers have empty tile lists, including on a complete
      // draw. Their respective owners validate every texture instead.
      if ((!entrance && !src.canReuseBiomePixels?.()) || typeof src.__drawViewport !== 'function') return;
      const bounds = item.getBounds?.(true);
      if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return;
      state.push(item, src, src.__drawViewport, item.compositeOperation, visible,
        bounds.x, bounds.y, bounds.width, bounds.height);
      continue;
    }
    // Ask OSD for its current selection, including any retained tiles. A
    // matching camera alone says nothing about a tile that arrived late.
    const tiles = update ? item.getTilesToDraw() : item.lastDrawn;
    if (!tiles || (visible && !tiles.length)) return;
    if (visible && src.__staticBackground) background = true;
    if (visible && src.__seededSkyDetail) visibleSky = true;
    state.push(item, src, item.compositeOperation, visible, tiles.length);
    for (const { tile } of tiles) {
      if (!tile.loaded || tile.processing || tile.opacity !== 1 || tile.flipped) return;
      const pixels = drawer.getDataToDraw(tile);
      if (!pixels || pixels.isContextLost?.()) return;
      state.push(tile, pixels, tile.cacheKey, tile.position.x, tile.position.y, tile.size.x, tile.size.y);
    }
  }
  return background ? { state, visibleSky } : undefined;
}

/** Install before terrain-display takes ownership of the drawer. Its
 * separate lower and upper passes always draw, as does the first map. */
export function installTransitionBackdrop(viewer: any) {
  const drawer = viewer.drawer;
  if (!drawer || installed.has(drawer) || drawer.drawRaster || drawer.getType?.() !== 'canvas' ||
      !drawer.canvas || !drawer.context || !drawer._calculateCanvasSize || !drawer.getDataToDraw) return;
  const draw = drawer.draw;
  let owner: { cancel: () => void; defer: Pass['defer'] } | undefined;
  let underlay: Underlay | undefined;
  const releaseUnderlay = () => {
    underlay?.destroy();
    underlay = undefined;
  };
  let previous: ReturnType<typeof rasterState>;
  const reset = () => { previous = undefined; };
  const enable = (signal: AbortSignal, create?: CreateUnderlay) => {
    owner?.cancel();
    underlay ??= create?.(drawer);
    const releaseScene = beginSceneTransfer(drawer);
    let waiting = true;
    let sky: (() => void) | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const present = () => {
      if (!waiting) return;
      waiting = false;
      clearTimeout(timeout);
      viewer.removeHandler?.('terrain-frame-ready', present);
      viewer.removeHandler?.('viewport-change', present);
      const publish = sky;
      sky = undefined;
      publish?.();
    };
    // Only combine draws when the preceding sky is already on screen.
    // Always release on movement or a slow/failed terrain preparation.
    const defer = (publish: () => void) => {
      if (!waiting || !previous?.visibleSky || signal.aborted) return false;
      sky = publish;
      timeout ??= setTimeout(present, 300);
      return true;
    };
    const finish = () => {
      if (owner?.cancel !== cancel) return;
      owner = undefined;
      releaseScene();
      // Keep the last moving frame visible until the replacement draw.
      if (underlay?.visible) viewer.forceRedraw();
      else releaseUnderlay();
      reset();
      signal.removeEventListener('abort', cancel);
      present();
    };
    const cancel = () => { sky = undefined; finish(); };
    owner = { cancel, defer };
    viewer.addHandler?.('terrain-frame-ready', present);
    viewer.addHandler?.('viewport-change', present);
    signal.addEventListener('abort', cancel, { once: true });
    return finish;
  };
  const reuse = (items: any[]) => {
    const prior = previous?.state;
    if (!owner || !prior) return false;
    const state = rasterState(drawer, items, true)?.state;
    return !!state && state.length === prior.length && state.every((value, i) => value === prior[i]);
  };
  drawer.draw = function(this: any, items: any[]) {
    if (!owner && this === drawer && drawBakedFlight(drawer, items, draw)) return;
    if (!owner || this !== drawer) {
      // The newly attached terrain display owns its own lower surface.
      if (underlay) releaseUnderlay();
      if (owner) reset();
      return draw.call(this, items);
    }
    if (reuse(items)) {
      // A pending viewport can still need a refresh to schedule its
      // first frame. OSD also retains the normal setDrawn lifecycle.
      for (const item of items) if (item.opacity && item.source?.waitingForTerrain)
        this._drawTiles(item);
      return;
    }
    reset();
    const start = performance.now();
    if (underlay) {
      underlay.draw(items, draw);
      // Split motion frames cannot satisfy a single-canvas cache hit.
      if (underlay.visible) return;
    } else draw.call(this, items);
    // Keep the ordinary fast path when the browser already composites
    // these layers cheaply. A quarter of a 60 Hz frame is about 4 ms.
    if (owner && performance.now() - start >= 4) previous = rasterState(drawer, items, false);
  };
  drawer.canvas.addEventListener('contextrestored', reset);
  viewer.addHandler?.('before-destroy', releaseUnderlay);
  installed.set(drawer, { enable, defer: publish => owner?.defer(publish) ?? false });
}

export function beginTransitionBackdrop(viewer: any, signal: AbortSignal, create?: CreateUnderlay) {
  if (!signal.aborted) return installed.get((viewer?.viewer ?? viewer)?.drawer)?.enable(signal, create);
}

export function synchronizeSky(viewer: any, publish: () => void) {
  return installed.get((viewer.viewer ?? viewer).drawer)?.defer(publish);
}
