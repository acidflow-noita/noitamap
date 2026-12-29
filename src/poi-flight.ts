import { createFlightSurface } from './telescope/flight-tiles';
import { desktopInput } from './telescope/desktop-input';
import { bakedCutouts } from './telescope/baked-cutouts';
import { filtersReducedImages } from './telescope/navigation-sprite-shaders';

/** The camera updates immediately on each animation tick. Unlike a wheel
 * spring, it has no OSD destination to tell terrain what will be visible. */
export type FlightCamera = { x: number; y: number; zoom: number };
type Flight = { split?: boolean; next?: FlightCamera; landing?: FlightCamera; surface?: ReturnType<typeof createFlightSurface> };
const flights = new WeakMap<object, Flight>();
const retiring = new WeakMap<object, () => void>();
const prepared = new WeakMap<object, () => Flight['surface']>();

function canAccelerate(canvas?: HTMLCanvasElement) {
  const nav = globalThis.navigator as Navigator & { deviceMemory?: number };
  return !!canvas?.parentElement && canvas.width * canvas.height <= 8 * 1024 * 1024 &&
    typeof WebGL2RenderingContext !== 'undefined' && !!nav && (!nav.maxTouchPoints || desktopInput(nav)) &&
    nav.hardwareConcurrency >= 4 && (nav.deviceMemory ?? 4) >= 4;
}

/** On a published map the first big texture upload can stall the very
 * first camera tick. Prepare already visible tiles during search, without
 * requesting any more tiles. The viewer never waits for this work. */
export function installSearchWarmup(viewer: any) {
  if (typeof requestIdleCallback !== 'function' || typeof cancelIdleCallback !== 'function') return;
  let surface: Flight['surface'], idle: number | undefined, expiry: ReturnType<typeof setTimeout> | undefined;
  let tiles: any[] = [];
  function take() {
    if (idle !== undefined) cancelIdleCallback(idle);
    idle = undefined;
    clearTimeout(expiry);
    tiles = [];
    const value = surface;
    surface = undefined;
    return value;
  }
  function release() { take()?.remove(); }
  function prepare(deadline: IdleDeadline) {
    idle = undefined;
    if (document.hidden || viewer.isAnimating?.() || flyingToPOI(viewer.viewport)) return;
    try {
      if (!surface) {
        const world = viewer.world;
        const images = Array.from({ length: world.getItemCount() }, (_, i) => world.getItemAt(i));
        if (viewer.drawer.getType?.() !== 'canvas' || !images.some(i => i.source.__bakedDzi) || !filtersReducedImages()) return;
        surface = createFlightSurface(viewer.drawer);
        if (!surface) return;
        for (const item of images) if (item.opacity && !item.source.__drawViewport)
          for (const entry of item.lastDrawn ?? []) tiles.push(entry.tile);
      }
      surface.warm(tiles, deadline);
      if (tiles.length) idle = requestIdleCallback(prepare);
    } catch { release(); }
  }
  function search(event: Event) {
    if ((event.target as HTMLElement)?.id !== 'unified-search-input' || !canAccelerate(viewer.drawer?.canvas)) return;
    clearTimeout(expiry);
    expiry = setTimeout(release, 5000);
    if (idle === undefined && (!surface || tiles.length)) idle = requestIdleCallback(prepare);
  }
  prepared.set(viewer, take);
  document.addEventListener('focusin', search);
  document.addEventListener('input', search);
  viewer.addHandler('close', release);
  viewer.addOnceHandler('before-destroy', () => {
    document.removeEventListener('focusin', search);
    document.removeEventListener('input', search);
    prepared.delete(viewer);
    release();
  });
}

export const flightCamera = (viewport: object) => flights.get(viewport)?.next;
export const flightLanding = (viewport: object) => flights.get(viewport)?.landing;
export const flyingToPOI = (viewport: object) => flights.has(viewport);

export function beginPOIFlight(viewer: any, target: FlightCamera) {
  const { viewport, world } = viewer;
  retiring.get(viewer)?.();
  const flight: Flight = { surface: prepared.get(viewer)?.() };
  flights.set(viewport, flight);
  // The camera crosses some intermediate levels in a single refresh.
  // Don't let their downloads displace the destination's detail. Keep
  // drawing the full selection and let OSD continue loading along the way.
  const limits = new Map<any, number>();
  for (let i = 0; i < (world?.getItemCount?.() ?? 0); i++) {
    const item = world.getItemAt(i);
    // The flight's final view is known before the first tick. Warm the
    // landing and one patch around it while the broad view is in transit.
    const edges = item.source?.__worldEdgeDetail;
    if (edges && target.zoom > 0 && !viewport.getRotation?.(true) && !viewport.getFlip?.()) {
      const size = viewport.getContainerSize();
      const dx = .5 / target.zoom, dy = dx * size.y / size.x;
      const wanted = () => flights.get(viewport) === flight;
      void edges.prefetch({ left: target.x - dx - 256, top: target.y - dy - 256,
        right: target.x + dx + 256, bottom: target.y + dy + 256 }, size.x, size.y, wanted, true)
        .catch(() => { /* The normal camera request retries missing patches. */ });
    }
    if (!item.source?.__staticBackground && !item.source?.__bakedDzi && !item.source?.__seededSkyOverview) continue;
    if (item._currentMaxTilesPerFrame > 1) {
      limits.set(item, item._currentMaxTilesPerFrame);
      item._currentMaxTilesPerFrame = 1;
    }
  }
  const release = viewer.staticBackgroundResidency?.prepareFlight?.(target);
  return {
    lookAhead(next: FlightCamera, approaching = false) {
      flight.next = next;
      flight.landing = approaching ? target : undefined;
    },
    end() {
      if (flights.get(viewport) !== flight) return;
      flights.delete(viewport);
      for (const [item, limit] of limits) item._currentMaxTilesPerFrame = limit;
      release?.();
      if (flight.surface) {
        // Keep the last frame visible until the normal surface is painted.
        const surface = flight.surface;
        const remove = () => {
          retiring.delete(viewer);
          for (const name of ['update-viewport', 'close', 'before-destroy']) viewer.removeHandler(name, remove);
          surface.remove();
        };
        retiring.set(viewer, remove);
        for (const name of ['update-viewport', 'close', 'before-destroy']) viewer.addHandler(name, remove);
      }
      viewer.forceRedraw?.();
    },
  };
}

/** Keep the normal renderer on browsers that already composite these tiles
 * cheaply. A different layer order or camera transform needs the full drawer. */
export function drawBakedFlight(drawer: any, items: any[], paint: (this: any, items: any[]) => void) {
  const vp = drawer.viewport, flight = flights.get(vp);
  if (!flight) return false;
  const { canvas } = drawer;
  let direct = false;
  const standard = items.every(item => {
    if (!item.opacity) return true;
    if (item.opacity !== 1 || item.getRotation?.(true) || item.getFlip?.() || item.getClip?.() ||
        item.wrapHorizontal || item.wrapVertical || item.debugMode || item.blendTime ||
        (item._croppingPolygons && !bakedCutouts(item))) return false;
    const source = item.source;
    if (source.__drawViewport) { direct = true; return true; }
    return !direct && (source.__staticBackground || source.__seededSkyOverview || source.__bakedDzi);
  });
  if (standard && canAccelerate(canvas) && !vp.getRotation(true) && !vp.getFlip() && !drawer._viewportFlipped &&
      items.some(item => item.source.__bakedDzi)) {
    flight.split ??= filtersReducedImages();
    if (!flight.split) return false;
    try {
      flight.surface ??= createFlightSurface(drawer);
      if (flight.surface?.draw(items, paint)) return true;
    } catch { /* Discard the partial frame and paint through Canvas immediately. */ }
    flight.split = false;
  }
  flight.surface?.remove();
  flight.surface = undefined;
  return false;
}
