import type { ImageJob } from 'openseadragon';
import { CAPTURE_X_LIMIT } from "./telescope/world-coverage";
import { openingTileHint, startMapVersionCheck, getTileData, isDynamicMap, dynamicGameMode, NG_PLUS_MAP, NIGHTMARE_DEFAULT_SEED, MapName } from './data_sources/tile_data';
import { isLightMode } from './light-mode';

import { CHUNK_SIZE } from './constants';
import { cameraPixelDelta, readCameraMatrix } from './portals/geometry';
import { installCanvasRecovery, loadRasterTile, PIXEL_MAP_DRAW_OPTIONS } from './osd-pixel-rendering';
import { installBakedCutouts } from './telescope/baked-cutouts';
import { installMapTouch } from './osd-touch';
import { installTileContinuity } from './osd-tile-continuity';
import { installTerrainAdmission } from './osd-terrain-admission';
import { installTransitionBackdrop } from './telescope/transition-backdrop';
import { beginPOIFlight, installSearchWarmup } from './poi-flight';
import { installStaticBackgroundResidency } from './osd-static-background';
import { installOffscreenRedrawGuard } from './osd-offscreen-redraw';
import { skyMode } from './sky/modes';
import { skyOverviewRect } from './sky/overview';
import { primeSeededSky, showSeededSky } from './sky/layer';
import { parseURL } from './data_sources/url';
import { shouldUseBakedTerrain, useMapDrawer } from './renderer_settings';
import { mapDrawer } from './telescope/map-drawer';
import { installRegularBackground } from './regular-background/capture';
import { prepareRegularOverviews, seedRegularOverview } from './regular-background/overview';
import { readPublishedTile, regularPublication, snapshotURL } from './regular-background/publication';

declare const OpenSeadragon: any;

export type ZoomPos = {
  x: number;
  y: number;
  zoom: number;
};

type PanCurve = { x1: number; y1: number; x2: number; y2: number; cxW: number; cyW: number };

/** One world-space curve for both the camera route and its visible arrow. */
function createPanCurve(x1: number, y1: number, x2: number, y2: number): PanCurve {
  const dx = x2 - x1, dy = y2 - y1;
  const bend = dx < 0 ? -0.18 : 0.18;
  return { x1, y1, x2, y2, cxW: (x1 + x2) / 2 + dy * bend, cyW: (y1 + y2) / 2 - dx * bend };
}

type DziTileSource = any;
type VersionCheck = ReturnType<typeof startMapVersionCheck>;
type OpeningQuery = { query: string; usedHint?: string };

// Card owners tear down their Bootstrap instances before OSD detaches the DOM.
function dismissOverlayCards(element: HTMLElement): void {
  for (const card of element.querySelectorAll('.osOverlayPopup')) {
    card.dispatchEvent(new Event('map-card-remove'));
  }
}

export class AppOSD {
  public viewer: any; // OpenSeadragon.Viewer
  private mapName: MapName | null = null;
  private openingCamera?: { requested?: ZoomPos; applied: ZoomPos };
  private listeners: ((isLoading: boolean) => void)[] = [];

  private failedItems: Set<any> = new Set();

  constructor(mountTo: HTMLElement, useWebGL: boolean) {
    this.viewer = new OpenSeadragon.Viewer({
      element: mountTo,
      maxZoomPixelRatio: 70,
      showNavigator: false,
      showNavigationControl: false,
      crossOriginPolicy: 'Anonymous',
      drawer: (() => {
        if (!useWebGL && OpenSeadragon.CanvasDrawer && useMapDrawer()) {
          return [mapDrawer(OpenSeadragon), 'canvas'];
        }
        if (!useWebGL) {
          console.log('[OSD] Drawer: canvas');
          return 'canvas';
        }
        try {
          if (
            OpenSeadragon.WebGLDrawer &&
            typeof OpenSeadragon.WebGLDrawer.isSupported === 'function' &&
            OpenSeadragon.WebGLDrawer.isSupported()
          ) {
            console.log('[OSD] Drawer: webgl');
            return 'webgl';
          }
        } catch (e) {
          console.warn('WebGL check failed', e);
        }
        console.log('[OSD] Drawer: canvas (webgl not supported)');
        return 'canvas';
      })(),
      ...PIXEL_MAP_DRAW_OPTIONS,
      debugMode: false,
      // Canvas drawer: round transparent tiles to whole pixels once the
      // viewport is at rest so overlap seams don't show. The baked daily
      // overlay additionally rounds on every frame (baked-dzi-loader); the
      // other transparent layers (markers, scenes) are sparse enough that a
      // partial-coverage tile edge is invisible mid-animation.
      subPixelRoundingForTransparency: useWebGL
        ? OpenSeadragon.SUBPIXEL_ROUNDING_OCCURRENCES.ALWAYS
        : OpenSeadragon.SUBPIXEL_ROUNDING_OCCURRENCES.ONLY_AT_REST,
      minScrollDeltaTime: 10,
      springStiffness: 50,
      preserveViewport: true,
      // A tap immediately before a pinch must not turn the remaining
      // finger's pan into vertical drag-to-zoom.
      gestureSettingsTouch: { dblClickDragToZoom: false },
      gestureSettingsMouse: {
        clickToZoom: false,
      },
      opacity: 1,
    });
    installMapTouch(this.viewer);
    installCanvasRecovery(this.viewer);
    installBakedCutouts(this.viewer.drawer);
    installTileContinuity(this.viewer);
    installTerrainAdmission(this.viewer);
    installStaticBackgroundResidency(this.viewer);
    installOffscreenRedrawGuard(this.viewer, () => isDynamicMap(this.mapName));
    installTransitionBackdrop(this.viewer);
    installSearchWarmup(this.viewer);

    // Mobile layout can give OSD a one-pixel container on the opening frame.
    // Its resize scales that old camera by the screen diagonals. Reframe
    // after OSD resizes, while the visitor is still at the opening view.
    let resizedCamera: typeof this.openingCamera;
    this.addHandler('resize', () => {
      const camera = this.openingCamera;
      if (!camera) return;
      const { x, y, zoom } = this.getZoomPos();
      const same = Math.abs(zoom / camera.applied.zoom - 1) < 1e-8
        && Math.abs(x - camera.applied.x) < 1e-5 && Math.abs(y - camera.applied.y) < 1e-5;
      if (same) resizedCamera = camera;
      else this.openingCamera = resizedCamera = undefined;
    });
    this.addHandler('viewport-change', () => {
      if (resizedCamera && resizedCamera === this.openingCamera) {
        this.frameOpening(resizedCamera.requested);
      }
      resizedCamera = undefined;
    });

    this.addHandler('canvas-key', (event: any) => {
      // Case-insensitive so Shift+R (key "R") is caught too — OSD binds r/R to
      // rotate the viewport, which we disallow entirely (Shift+R is the drawing
      // tool's filled-rectangle hotkey and must not also spin the map).
      if (['q', 'w', 'e', 'r', 'a', 's', 'd', 'f'].includes(event.originalEvent.key.toLowerCase())) {
        event.preventDefaultAction = true;
      }
    });

    this.world.addHandler('remove-item', (event: any) => {
      const item = event.item;
      item.removeAllHandlers('fully-loaded-change');
      this.failedItems.delete(item);
      this.notifyLoadingStatus();
    });

    this.addHandler('tile-load-failed', (event: any) => {
      const item = event.tiledImage;
      if (item) {
        this.failedItems.add(item);
        this.notifyLoadingStatus();
      }
    });

    this.world.addHandler('add-item', (event: any) => {
      const item = event.item;
      item.addHandler('fully-loaded-change', () => this.notifyLoadingStatus());
      if ('Image' in item.source) {
        const image = (item.source as DziTileSource).Image;
        if (image && image.TopLeft) {
          item.setPosition(new OpenSeadragon.Point(Number(image.TopLeft.X), Number(image.TopLeft.Y)), true);
          item.setWidth(Number(image.Size.Width), true);
        }
      }
      this.notifyLoadingStatus();
    });
  }

  // Proxy common OSD properties and methods
  get viewport() {
    return this.viewer.viewport;
  }
  get world() {
    return this.viewer.world;
  }
  get element() {
    return this.viewer.element;
  }
  get canvas() {
    return this.viewer.canvas || this.viewer.element.querySelector('.openseadragon-canvas');
  }
  get innerTracker() {
    return this.viewer.innerTracker;
  }

  setMouseNavEnabled(enabled: boolean) {
    this.viewer.setMouseNavEnabled(enabled);
  }
  isMouseNavEnabled() {
    return this.viewer.isMouseNavEnabled();
  }

  addHandler(name: string, handler: (event: any) => void) {
    this.viewer.addHandler(name, handler);
  }
  removeHandler(name: string, handler: (event: any) => void) {
    this.viewer.removeHandler(name, handler);
  }
  addOnceHandler(name: string, handler: (event: any) => void) {
    this.viewer.addOnceHandler(name, handler);
  }

  addTiledImage(options: any) {
    this.viewer.addTiledImage(options);
  }
  addOverlay(options: any) {
    this.viewer.addOverlay(options);
  }
  clearOverlays() {
    this.disposeOverlayPopovers();
    this.viewer.clearOverlays();
  }
  removeOverlay(el: HTMLElement) {
    dismissOverlayCards(el);
    this.viewer.removeOverlay(el);
  }

  private disposeOverlayPopovers() {
    // POI cards are rebuilt per map; cached biome overlays remain reusable.
    for (const overlay of this.viewer.currentOverlays ?? []) {
      dismissOverlayCards(overlay.element);
    }
  }

  open(sources: any) {
    this.disposeOverlayPopovers();
    this.viewer.open(sources);
  }
  isOpen() {
    return this.viewer.isOpen();
  }

  private static getTileSources(mapName: MapName): DziTileSource[] {
    return getTileData(mapName, isLightMode()).map(({ url, dziContent }) => {
      // Preserve OSD's URL, geometry and overlap interpretation, using the
      // exact descriptor already captured by the map-definition build.
      const options = OpenSeadragon.DziTileSource.prototype.configure(JSON.parse(dziContent), url);
      // Request the static captures as blobs too. OSD can decode a blob into
      // an ImageBitmap in its worker. With <img>, Firefox can defer the WebP
      // decode until CanvasDrawer copies a whole batch on the input thread.
      return {
        tileSource: new OpenSeadragon.DziTileSource(options),
        loadTilesWithAjax: typeof createImageBitmap === 'function',
      };
    });
  }

  private getAllItems(): any[] {
    const items = [];
    for (let i = 0; i < this.world.getItemCount(); i++) {
      items.push(this.world.getItemAt(i));
    }
    return items;
  }

  private notifyLoadingStatus() {
    const isLoading = this.isLoading();
    this.listeners.forEach(fn => fn(isLoading));
  }

  isLoading(): boolean {
    const isFullyLoaded = this.getAllItems().reduce((isReady, item) => {
      if (this.failedItems.has(item)) return isReady;
      return (item as any).getDrawArea() !== null ? isReady && item.getFullyLoaded() : isReady;
    }, true);
    return !isFullyLoaded;
  }

  onLoading(cb: (isLoading: boolean) => void) {
    this.listeners.push(cb);
    cb(this.isLoading());
  }

  private openSources(sources: any): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        this.removeHandler('open-failed', failed);
        this.removeHandler('open', opened);
      };
      const opened = () => {
        cleanup();
        resolve();
      };
      const failed = (error: unknown) => {
        cleanup();
        reject(error);
      };
      this.addHandler('open', opened);
      this.addHandler('open-failed', failed);
      try { this.open(sources); } catch (error) { failed(error); }
    });
  }

  getCombinedItemsRect(): any {
    if (this.world.getItemCount() === 0) return this.world.getHomeBounds();
    // True union of the DZI items' rects. Dynamic maps stack baked/composite
    // layers ON TOP of the static base DZIs, so summing widths (the old code)
    // produced a rect several times wider than the world and goto/home gained
    // huge dead space to the right. Non-DZI sources (marker/POI overlay tile
    // sources, which can overhang the world rect) are excluded.
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    let found = false;
    for (let i = 0; i < this.world.getItemCount(); i++) {
      const tiledImage = this.world.getItemAt(i);
      if (!('Image' in tiledImage.source)) continue;
      const item = tiledImage.getBoundsNoRotate();
      minX = Math.min(minX, item.x);
      minY = Math.min(minY, item.y);
      maxX = Math.max(maxX, item.x + item.width);
      maxY = Math.max(maxY, item.y + item.height);
      found = true;
    }
    if (!found) return this.world.getHomeBounds();
    return new OpenSeadragon.Rect(minX, minY, maxX - minX, maxY - minY);
  }

  getZoomPos(): ZoomPos {
    const viewport = this.viewport;
    const viewportCenter = viewport.getCenter();
    const viewportZoom = viewport.getZoom();
    return { x: viewportCenter.x, y: viewportCenter.y, zoom: viewportZoom };
  }

  setZoomPos(pos: ZoomPos): void {
    const { x, y, zoom } = pos;
    this.viewport.panTo(new OpenSeadragon.Point(x, y), true);
    this.viewport.zoomTo(zoom, undefined, true);
  }

  private cacheBustHandler?: any;
  private cacheBustRevision = 0;
  confirmedBackground?: Promise<boolean>;
  private bindCacheBustHandler(check: VersionCheck): void {
    if (this.mapName === null) throw new Error('this.mapName should not be null');
    if (this.cacheBustHandler) this.world.removeHandler('add-item', this.cacheBustHandler);
    const mapName = this.mapName, revision = ++this.cacheBustRevision;
    const { cached: versions, unconfirmed, pending } = check;
    const active = () => revision === this.cacheBustRevision && mapName === this.mapName && this.viewer.world;
    const openingQueries = new WeakMap<object, OpeningQuery>();
    this.cacheBustHandler = (event: any) => {
      const source = event.item.source as any;
      if (mapName === "nightmare-dynamic-main-branch" || mapName === "new-game-plus-dynamic-main-branch") {
        // Some tiled artwork is shared at full PW size. Retain its sampling
        // origin while clipping the two partial worlds to the captured frame.
        const item = event.item, bounds = item.getBoundsNoRotate(true);
        if (bounds.x < -CAPTURE_X_LIMIT || bounds.x + bounds.width > CAPTURE_X_LIMIT) {
          const size = item.getContentSize(), scale = size.x / bounds.width;
          const clip = item.getClip() ?? new OpenSeadragon.Rect(0, 0, size.x, size.y);
          const left = Math.min(clip.x + clip.width, Math.max(clip.x, (-CAPTURE_X_LIMIT - bounds.x) * scale));
          const right = Math.min(clip.x + clip.width, (CAPTURE_X_LIMIT - bounds.x) * scale);
          item.setClip(new OpenSeadragon.Rect(left, clip.y, Math.max(0, right - left), clip.height));
        }
      }
      // Baked daily DZIs carry their own per-bake cache-bust (set in
      // addBakedDZIsToOSD from the manifest). Don't clobber it.
      if (source.__bakedDzi || source.__bakedBust) return;
      if (typeof source.tilesUrl === 'string') {
        try {
          const origin = new URL(source.tilesUrl).origin;
          const version = versions[origin];
          // Only bust origins we have a real version for. Unknown origins
          // (e.g. the daily workers) would otherwise get a constant
          // "?v=undefined" that never changes across bakes -> stale tiles.
          if (version !== undefined) {
            source.queryParams = `?v=${encodeURIComponent(version)}`;
            if (isDynamicMap(mapName)) source.__staticBackground = true;
            const publication = mapName === 'dynamic-main-branch' && regularPublication(source.tilesUrl);
            const provisionalVersion = unconfirmed.has(origin);
            const hint = provisionalVersion ? openingTileHint(mapName, source.tilesUrl) : undefined;
            const seeded = publication && seedRegularOverview(event.item, provisionalVersion ? hint : version);
            if ((provisionalVersion || publication) && event.item.loadTilesWithAjax &&
              navigator.onLine !== false && typeof AbortSignal.any === 'function') {
              const query = source.queryParams;
              const opening: OpeningQuery | undefined = provisionalVersion
                ? { query, usedHint: seeded ? hint : undefined } : undefined;
              if (opening) openingQueries.set(source, opening);
              const download = source.downloadTileStart;
              source.downloadTileStart = function(job: ImageJob) {
                // OSD freezes the URL when a tile is queued. Revalidate a
                // provisional URL with the latest known version at dispatch.
                let url = job.src;
                const revalidate = opening && url.endsWith(query);
                if (revalidate && active() && url.startsWith(source.tilesUrl)) {
                  const provisional = unconfirmed.has(origin);
                  const current = provisional ? hint : versions[origin];
                  if (provisional) opening.usedHint = hint;
                  if (current) url = url.slice(0, -query.length) + `?v=${encodeURIComponent(current)}`;
                }
                const mirror = publication && snapshotURL(publication, url);
                if (mirror) return loadRasterTile(job, signal =>
                  readPublishedTile(publication, url, mirror, revalidate ? 'no-cache' : 'default', signal));
                if (!revalidate) return download.call(this, job);
                return loadRasterTile(job, async signal => {
                  const response = await fetch(url, { cache: 'no-cache', signal });
                  if (!response.ok) throw new Error(`Static tile returned HTTP ${response.status}`);
                  return response.blob();
                });
              };
            }
          }
        } catch (e) {}
      }
    };
    this.world.addHandler('add-item', this.cacheBustHandler!);
    // Version checks refresh the already usable map. Never block opening its
    // bundled DZI descriptors, and never change a daily bake's own version.
    const refresh = (origin: string, version?: string) => {
      if (!active() || !version) return;
      versions[origin] = version;
      unconfirmed.delete(origin);
      const query = `?v=${encodeURIComponent(version)}`;
      let changedPixels = false;
      for (const item of this.getAllItems()) {
        const source = item.source;
        if (source.__bakedDzi || source.__bakedBust || typeof source.tilesUrl !== 'string') continue;
        try { if (new URL(source.tilesUrl).origin !== origin) continue; } catch { continue; }
        const opening = openingQueries.get(source);
        const changed = opening?.usedHint !== undefined && opening.usedHint !== version;
        if (source.queryParams === query && !changed) continue;
        const validatedOnLoad = opening && opening.query === source.queryParams;
        source.queryParams = query;
        if (validatedOnLoad && !changed) continue;
        // Keep the item, camera, clipping and overlay order. OSD caches each
        // tile's URL separately, so resetting pixels alone keeps the old URL.
        item.reset();
        item.tilesMatrix = {};
        changedPixels = true;
        this.viewer.raiseEvent('map-source-version-change', { item });
      }
      if (changedPixels) this.viewer.forceRedraw();
    };
    for (const [origin, request] of pending) {
      void request.then(version => refresh(origin, version))
        .catch(error => console.warn('[OSD] Map version refresh failed:', error));
    }
    this.confirmedBackground = Promise.all(pending.values()).then(
      versions => !!active() && versions.length === 3 && versions.every(Boolean), () => false);
  }

  async setMap(mapName: MapName, pos?: ZoomPos): Promise<void> {
    if (mapName === this.mapName) return;
    await this.openBaseMap(mapName, pos);
    await this.addMapOverlays(mapName);
  }

  async addMapOverlays(mapName: MapName, loaded?: Pick<typeof import('./data_sources/overlays'), 'createOverlays'>): Promise<void> {
    // The toolbar already imported the factory. Keep it out of the bare
    // viewer entry and preserve the asynchronous ownership check below.
    const { createOverlays } = await (loaded ?? import('./data_sources/overlays'));
    if (this.mapName !== mapName) return;
    const overlays = createOverlays(mapName);
    // OSD reads each wrapper's client size immediately after attaching it.
    // Stage the batch off-document so those reads cannot force layout. The
    // next draw measures points together. Rectangles use map coordinates.
    const container: HTMLElement = this.viewer.overlaysContainer;
    const batch = document.createDocumentFragment();
    this.viewer.overlaysContainer = batch;
    try {
      for (const overlay of overlays) this.addOverlay(overlay);
    } finally {
      this.viewer.overlaysContainer = container;
      container.appendChild(batch);
      this.viewer.forceRedraw();
    }
  }

  releaseOpeningBackground?: () => void;

  private waitForOpeningTerrain(): void {
    // A close underground link can otherwise show an unrelated pool or
    // a flat rock face from the Regular capture for several frames. Let
    // OSD draw normally. An exact saved camera lives on its own layer.
    const viewer = this.viewer, container = viewer.canvas as HTMLElement;
    const events = ['terrain-ready', 'map-change-start', 'before-destroy'];
    const release = () => {
      clearTimeout(timeout);
      for (const name of events) viewer.removeHandler(name, release);
      container.removeAttribute('data-awaiting-terrain');
      this.releaseOpeningBackground = undefined;
    };
    this.releaseOpeningBackground = release;
    for (const name of events) viewer.addHandler(name, release);
    const timeout = setTimeout(release, 5000); // Also bound a stalled module download.
    // The terrain drawer copies the canvas's inline styles to new planes.
    container.setAttribute('data-awaiting-terrain', '');
  }

  /** Open and frame the tile sources without loading POI cards or toolbar code. */
  async openBaseMap(mapName: MapName, pos?: ZoomPos, versions?: VersionCheck): Promise<void> {
    if (mapName === this.mapName) return;
    this.cancelNavigation();
    this.openingCamera = undefined;
    this.viewer.raiseEvent('map-change-start', { mapName });
    this.mapName = mapName;
    const check = versions?.mapName === mapName ? versions : startMapVersionCheck(mapName);
    this.bindCacheBustHandler(check);
    this.world.removeAll();
    const sources = AppOSD.getTileSources(mapName);
    if (isDynamicMap(mapName)) {
      if (mapName === 'dynamic-main-branch') {
        prepareRegularOverviews(sources);
        const revision = this.cacheBustRevision;
        const current = () => revision === this.cacheBustRevision && this.mapName === mapName &&
          this.viewer.world && !this.viewer.__regularBackground &&
          !this.getAllItems().some(item => item.source?.__bakedDzi);
        installRegularBackground(this.viewer, sources, check, () => {
          void import('./telescope/telescope-osd-bridge').then(api => {
            if (current()) return api.ensurePersistentBiomeBackgrounds(this, current);
          }).catch(error => console.warn('[Map] Biome artwork unavailable', error));
        });
      }
      const route = parseURL();
      const level = mapName === NG_PLUS_MAP ? (route.ngPlus ?? 1) : 0;
      const mode = skyMode(dynamicGameMode(mapName), level);
      const pixelScale = (pos?.zoom ?? 0) * (this.viewer.drawer?.canvas?.width ?? 0);
      if (versions && mapName === 'dynamic-main-branch' && route.seed !== undefined && !route.dailySeed &&
          pos && pixelScale >= 1 && pos.y * pixelScale > this.viewer.drawer.canvas.height / 2)
        this.waitForOpeningTerrain();
      primeSeededSky(this, mode, pixelScale * skyOverviewRect.step > 1);
      // A seed-only link can still resolve to today's or yesterday's bake.
      // Prepare its artwork now, then display the authoritative opening clock.
      const liveOnly = level > 1 || (mode === 'nightmare' && route.seed !== NIGHTMARE_DEFAULT_SEED)
        || !shouldUseBakedTerrain(window.location.search);
      if (route.seed !== undefined && liveOnly)
        showSeededSky(this, route.seed, level, Date.now(), undefined, mode);
    }
    const opened = this.openSources(sources);
    this.clearOverlays();
    await opened;
    if (this.mapName === mapName) this.frameOpening(pos);
  }

  private frameOpening(pos?: ZoomPos): void {
    const fullSize = this.getCombinedItemsRect();
    if (pos) {
      // Fitting the whole world first would fire a pan to its center and
      // cancel an exact saved view, even on a same-size resize. Apply the
      // same fit limit directly at the requested center.
      const rotation = this.viewport.getRotation();
      const bounds = rotation ? fullSize.rotate(rotation).getBoundingBox() : fullSize;
      const fitWidth = Math.max(bounds.width, bounds.height * this.viewport.getAspectRatio());
      this.setZoomPos({ x: pos.x, y: pos.y, zoom: Math.max(pos.zoom, 1 / fitWidth) });
    } else {
      this.viewport.fitBounds(fullSize, true);
    }
    this.openingCamera = { requested: pos, applied: this.getZoomPos() };
    // Start the visible detail before OSD's first level walk. Its loading
    // coverage then suppresses intermediate downloads. Pinned overviews and
    // missing-tile fallback stay available during navigation.
    if (isDynamicMap(this.mapName)) this.viewer.staticBackgroundResidency?.prepareCamera();
  }

  /** Fly to a POI with a single camera clock. False means interrupted. */
  panToTarget(x: number, y: number, opts?: { offsetXPx?: number; offsetYPx?: number; reportHighlight?: boolean }): Promise<boolean> {
    this.cancelActivePan();
    this.removePanTrail();
    if (!Number.isFinite(x) || !Number.isFinite(y)) return Promise.resolve(false);
    const id = this.panNavigationId = (this.panNavigationId || 0) + 1;
    const report = !!opts?.reportHighlight, target = { worldX: x, worldY: y };
    let finished = false;
    const finishReport = (completed: boolean) => {
      if (finished) return;
      finished = true;
      if (report) this.viewer.raiseEvent?.('report-navigation-end', { id, target, completed });
    };
    if (report) this.viewer.raiseEvent?.('report-navigation-start', { id, target });
    const viewport = this.viewport;
    // Read the rendered position, not the target of an unfinished OSD spring.
    const here = viewport.getCenter(true);
    const startZoom = viewport.getZoom(true);
    const canvas = this.viewer.canvas as HTMLElement;
    const width = canvas?.clientWidth || 1200;
    const height = canvas?.clientHeight || 800;
    const matrix = this.renderedCameraMatrix();
    const offset = Math.max(-(width - 1) / 2, Math.min(opts?.offsetXPx ?? 0, (width - 1) / 2));
    const offsetY = Math.max(-(height - 1) / 2, Math.min(opts?.offsetYPx ?? 0, (height - 1) / 2));
    const visibleWidth = width - Math.abs(offset) * 2, visibleHeight = height - Math.abs(offsetY) * 2;
    const endZoom = Math.min(visibleWidth * startZoom / (CHUNK_SIZE * (Math.abs(matrix.a) + Math.abs(matrix.c))),
      visibleHeight * startZoom / (CHUNK_SIZE * (Math.abs(matrix.b) + Math.abs(matrix.d))));
    const centerX = matrix.a * here.x + matrix.c * here.y + matrix.e;
    const centerY = matrix.b * here.x + matrix.d * here.y + matrix.f;
    const shift = cameraPixelDelta(matrix, offset + centerX - width / 2, offsetY + centerY - height / 2);
    if (!shift || !Number.isFinite(endZoom) || endZoom <= 0) { finishReport(false); return Promise.resolve(false); }
    const startVisibleX = here.x - shift.x;
    const startVisibleY = here.y - shift.y;
    const distance = Math.hypot(startVisibleX - x, startVisibleY - y);
    const curve = createPanCurve(startVisibleX, startVisibleY, x, y);
    const startLog = Math.log(startZoom), endLog = Math.log(endZoom);
    const midpointX = (curve.x1 + 2 * curve.cxW + curve.x2) / 4;
    const midpointY = (curve.y1 + 2 * curve.cyW + curve.y2) / 4;
    // At the overview, fit the entire arrow around the camera's actual curved
    // route midpoint, including the part of the canvas covered by a sidebar.
    const projected = [[curve.x1, curve.y1], [curve.cxW, curve.cyW], [curve.x2, curve.y2]].map(([px, py]) => ({
      x: (matrix.a * (px - midpointX) + matrix.c * (py - midpointY)) / startZoom,
      y: (matrix.b * (px - midpointX) + matrix.d * (py - midpointY)) / startZoom,
    }));
    const unitScale = Math.hypot(matrix.a, matrix.b) / startZoom;
    const spanX = Math.max(CHUNK_SIZE * unitScale, 2.3 * Math.max(...projected.map(point => Math.abs(point.x))));
    const spanY = Math.max(CHUNK_SIZE * unitScale, 2.3 * Math.max(...projected.map(point => Math.abs(point.y))));
    const overviewZoom = Math.min(startZoom, endZoom, visibleWidth / spanX, visibleHeight / spanY);
    const overviewLog = Math.log(overviewZoom);
    const hasOverview = distance > CHUNK_SIZE / 2;
    const duration = hasOverview ? Math.max(1400, Math.min(2600, 1100 + distance * .08)) : 650;
    // Skip a zoom leg if the current view already has the required scale.
    const travelStart = startZoom > overviewZoom * (1 + 1e-9) ? .25 : 0;
    // When the route is already in sight, reserve the unused departure
    // time for the much larger zoom into the result.
    const travelEnd = endZoom > overviewZoom * (1 + 1e-9) ? travelStart + .5 : 1;
    const ease = (t: number) => t * t * (3 - 2 * t);
    const camera = (t: number) => {
      const travel = hasOverview ? Math.max(0, Math.min(1, (t - travelStart) / (travelEnd - travelStart))) : t;
      const u = ease(travel);
      // Three non-overlapping phases. Keep the origin anchored while zooming
      // out, hold the overview scale throughout travel, then keep the target
      // anchored while zooming in. Zoom must never start halfway along the path.
      const logZoom = !hasOverview ? startLog + (endLog - startLog) * u
        : t < travelStart ? startLog + (overviewLog - startLog) * ease(t / travelStart)
        : t > travelEnd ? overviewLog + (endLog - overviewLog) * ease((t - travelEnd) / (1 - travelEnd))
        : overviewLog;
      const zoom = t === 1 ? endZoom : Math.exp(logZoom);
      const v = 1 - u;
      // Follow the arrow, with the visible (sidebar-free) center on the curve.
      return { zoom,
        x: v * v * curve.x1 + 2 * v * u * curve.cxW + u * u * curve.x2 + shift.x * startZoom / zoom,
        y: v * v * curve.y1 + 2 * v * u * curve.cyW + u * u * curve.y2 + shift.y * startZoom / zoom,
      };
    };
    const apply = (t: number) => {
      const { x, y, zoom } = camera(t);
      if (zoom !== viewport.getZoom(true) || zoom !== viewport.getZoom(false)) viewport.zoomTo(zoom, null, true);
      viewport.panTo(new OpenSeadragon.Point(x, y), true);
    };
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      apply(1);
      finishReport(true);
      return Promise.resolve(true);
    }
    if (hasOverview) this.addPanTrail(curve, !report);
    return new Promise<boolean>(resolve => {
      const flight = beginPOIFlight(this.viewer, camera(1));
      const start = performance.now();
      const events = ['canvas-drag', 'canvas-scroll', 'canvas-press', 'canvas-key', 'close', 'rotate', 'flip'];
      const cleanup = () => {
        flight.end();
        for (const event of events) this.viewer.removeHandler(event, interrupt);
        this.activePanCancel = null;
      };
      const interrupt = () => { this.cancelActivePan(); this.removePanTrail(); };
      this.activePanCancel = () => { cleanup(); finishReport(false); resolve(false); };
      const tick = (now: number) => {
        const t = Math.min(1, Math.max(0, (now - start) / duration));
        const stop = t < travelStart ? travelStart : t < travelEnd ? travelEnd : 1;
        const approaching = hasOverview && travelEnd < 1 &&
          (t >= travelEnd || (overviewZoom * width < .5 && t + 200 / duration >= travelEnd));
        flight.lookAhead(camera(Math.min(stop, t + 200 / duration)), approaching);
        apply(t);
        if (t < 1) this.activePanRaf = requestAnimationFrame(tick);
        else {
          this.activePanRaf = 0;
          cleanup();
          if (!report) this.addPulseMarker(x, y);
          this.panTimer = setTimeout(() => { this.removePanTrail(); this.panTimer = undefined; }, 400);
          finishReport(true);
          resolve(true);
        }
      };
      for (const event of events) this.viewer.addHandler(event, interrupt);
      this.activePanRaf = requestAnimationFrame(tick);
    });
  }

  private panTimer: any = undefined;
  private activePanRaf: number = 0;
  private activePanCancel: (() => void) | null = null;
  private panNavigationId = 0;

  private renderedCameraMatrix() {
    return readCameraMatrix((x, y) => this.viewport.pixelFromPoint(new OpenSeadragon.Point(x, y), true),
      this.canvas.clientWidth, this.viewport.getFlip?.());
  }

  /** Cancel an explicit POI flight without changing the rendered camera position. */
  cancelNavigation(): void {
    this.cancelActivePan();
    this.removePanTrail();
  }

  /** Stop any active fly-to animation immediately. Called by the next pan
   *  before it kicks off so we don't have two rAF loops fighting over the
   *  viewport. */
  private cancelActivePan(): void {
    if (this.activePanCancel) {
      this.activePanCancel();
      this.activePanCancel = null;
    }
    if (this.activePanRaf) {
      cancelAnimationFrame(this.activePanRaf);
      this.activePanRaf = 0;
    }
    if (this.panTimer) {
      clearTimeout(this.panTimer);
      this.panTimer = undefined;
    }
  }

  /** Add an SVG trail line overlay connecting origin to destination */
  private addPanTrail(curve: PanCurve, showTarget = true) {
    this.removePanTrail();
    const container = this.viewer.container as HTMLElement;

    const SVG_NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'pan-trail-svg');
    svg.style.cssText = `
      position: absolute; top: 0; left: 0; width: 100%; height: 100%;
      pointer-events: none; z-index: 9999; overflow: hidden; contain: strict;
    `;

    // Unique IDs per-instance — if two trails ever co-exist (shouldn't, but be
    // safe) their <defs> won't collide.
    const uid = `pt-${Math.random().toString(36).slice(2, 8)}`;
    const gradId = `${uid}-grad`;
    const arrowId = `${uid}-arrow`;
    const trailColor = 'var(--report-marker-selected, #6ee7b7)';
    const trailColorBright = trailColor;

    // No SVG filters: long offscreen paths otherwise allocate huge blur surfaces.
    // The gradient runs along the line in user-space coords so the trail
    // fades up from a faint tail to a bright arrowhead. Endpoints get updated
    // every frame in updatePanTrailPositions(). Opacities are bumped so the
    // tail is still clearly readable instead of fading into the map.
    svg.innerHTML = `
      <defs>
        <linearGradient id="${gradId}" gradientUnits="userSpaceOnUse">
          <stop offset="0%"   stop-color="${trailColor}" stop-opacity="0.55"/>
          <stop offset="60%"  stop-color="${trailColor}" stop-opacity="0.85"/>
          <stop offset="100%" stop-color="${trailColorBright}" stop-opacity="1"/>
        </linearGradient>
        <marker id="${arrowId}" viewBox="0 0 12 12" refX="10" refY="6"
                markerWidth="9" markerHeight="9" orient="auto-start-reverse">
          <path d="M 0 0 L 12 6 L 0 12 L 3 6 Z"
                fill="${trailColorBright}"
                stroke="${trailColorBright}" stroke-linejoin="round" stroke-width="1"/>
        </marker>
      </defs>
    `;

    // Project the shared world-space route into the current viewport.
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('class', 'pan-trail-line');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', `url(#${gradId})`);
    path.setAttribute('stroke-width', '4');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('marker-end', `url(#${arrowId})`);
    svg.appendChild(path);

    // Destination: a small filled dot plus a thin outer ring for a "target"
    // motif. Subtler than the old fat green blob.
    const ring = document.createElementNS(SVG_NS, 'circle');
    ring.setAttribute('class', 'pan-trail-ring');
    ring.setAttribute('r', '10');
    ring.setAttribute('fill', 'none');
    ring.setAttribute('stroke', trailColorBright);
    ring.setAttribute('stroke-width', '1.5');
    ring.setAttribute('stroke-opacity', '0.7');
    if (showTarget) svg.appendChild(ring);

    const dot = document.createElementNS(SVG_NS, 'circle');
    dot.setAttribute('class', 'pan-trail-dot');
    dot.setAttribute('r', '3.5');
    dot.setAttribute('fill', trailColorBright);
    if (showTarget) svg.appendChild(dot);

    // Pick up the gradient element so we can update its endpoints per frame.
    const gradient = svg.querySelector(`#${gradId}`) as SVGLinearGradientElement;

    container.appendChild(svg);

    // The camera evaluates this exact same, fixed world-space curve.
    this.panTrailData = { svg, path, dot, ring, gradient, ...curve };
    this.updatePanTrailPositions();

    // Listen to viewport changes to update line positions
    this.panTrailViewportHandler = () => this.updatePanTrailPositions();
    this.viewer.addHandler('update-viewport', this.panTrailViewportHandler);
  }

  private panTrailData: {
    svg: SVGSVGElement;
    path: SVGPathElement;
    dot: SVGCircleElement;
    ring: SVGCircleElement;
    gradient: SVGLinearGradientElement;
    x1: number;
    y1: number;
    x2: number;
    y2: number;
    cxW: number;
    cyW: number;
  } | null = null;
  private panTrailViewportHandler: (() => void) | null = null;

  private updatePanTrailPositions() {
    if (!this.panTrailData) return;
    const { path, dot, ring, gradient, x1, y1, x2, y2, cxW, cyW } = this.panTrailData;
    const matrix = this.renderedCameraMatrix();
    const project = (x: number, y: number) => ({ x: matrix.a * x + matrix.c * y + matrix.e, y: matrix.b * x + matrix.d * y + matrix.f });
    const p1 = project(x1, y1), p2 = project(x2, y2);
    // World control point → pixel control point. Because the viewport
    // transform is uniform-scale + translate, this preserves the arc's
    // shape: the curve looks identical relative to the line at every zoom
    // level. No more "warping" or direction flips during the cinematic.
    const cp = project(cxW, cyW);

    path.setAttribute('d', `M ${p1.x} ${p1.y} Q ${cp.x} ${cp.y} ${p2.x} ${p2.y}`);

    // Gradient runs along the straight start→end vector. Userspace coords so
    // the fade tracks the trail no matter how big the canvas is.
    gradient.setAttribute('x1', String(p1.x));
    gradient.setAttribute('y1', String(p1.y));
    gradient.setAttribute('x2', String(p2.x));
    gradient.setAttribute('y2', String(p2.y));

    dot.setAttribute('cx', String(p2.x));
    dot.setAttribute('cy', String(p2.y));
    ring.setAttribute('cx', String(p2.x));
    ring.setAttribute('cy', String(p2.y));
  }

  private removePanTrail() {
    if (this.panTrailViewportHandler) {
      this.viewer.removeHandler('update-viewport', this.panTrailViewportHandler);
      this.panTrailViewportHandler = null;
    }
    if (this.panTrailData) {
      this.panTrailData.svg.remove();
      this.panTrailData = null;
    }
  }

  /** Add a pulsing circle at the destination that fades out */
  private addPulseMarker(x: number, y: number) {
    // Remove any existing pulse
    const old = this.viewer.container.querySelector('.pan-pulse-marker');
    if (old) old.remove();

    const el = document.createElement('div');
    el.className = 'pan-pulse-marker';
    el.style.cssText = `
      position: absolute; width: 20px; height: 20px;
      border: 2px solid var(--report-marker-selected, #6ee7b7); border-radius: 50%;
      pointer-events: none; z-index: 9998;
      animation: pan-pulse 1.5s ease-out forwards;
      transform: translate(-50%, -50%);
    `;

    // Position via OSD overlay system
    this.viewer.addOverlay({
      element: el,
      location: new OpenSeadragon.Point(x, y),
      placement: OpenSeadragon.Placement.CENTER,
    });

    // Auto-remove after animation
    setTimeout(() => {
      try {
        this.viewer.removeOverlay(el);
      } catch (_) {}
      el.remove();
    }, 1500);
  }

  private withSlowAnimation(cb: Function) {
    const viewport = this.viewport;
    const oldValues = {
      centerSpringXAnimationTime: viewport.centerSpringX.animationTime,
      centerSpringYAnimationTime: viewport.centerSpringY.animationTime,
      zoomSpringAnimationTime: viewport.zoomSpring.animationTime,
    };
    viewport.centerSpringX.animationTime = 3.75;
    viewport.centerSpringY.animationTime = 3.75;
    viewport.zoomSpring.animationTime = 1.75;
    cb();
    viewport.centerSpringX.animationTime = oldValues.centerSpringXAnimationTime;
    viewport.centerSpringY.animationTime = oldValues.centerSpringYAnimationTime;
    viewport.zoomSpring.animationTime = oldValues.zoomSpringAnimationTime;
  }
}
