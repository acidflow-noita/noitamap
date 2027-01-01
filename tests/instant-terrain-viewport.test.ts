// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TerrainFrameCache } from '../src/telescope/terrain-frame-cache';
import { beginPOIFlight } from '../src/poi-flight';
import { beginSceneTransfer, retirePainter, takePainter } from '../src/telescope/settled-scenes';
import { holdTerrainForJump, installTerrainDisplay, mapSurfaceSnapshot, restingSurfaces } from '../src/telescope/terrain-display';
import { createCanvas } from '@napi-rs/canvas';
import {
  createInstantTerrainViewport, fitLiveTerrainBuffer, installViewportLayerDrawing, planInstantTerrainViewport, touchTerrainGrid,
  type InstantTerrainViewportPlan,
} from '../src/telescope/instant-terrain-viewport';

let OSD: any;
const cleanups: Array<() => void> = [];
beforeAll(async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function(this: HTMLCanvasElement) {
    return createCanvas(this.width || 1, this.height || 1).getContext('2d') as any;
  });
  OSD = (await import('openseadragon')).default;
  vi.stubGlobal('OpenSeadragon', OSD);
});
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); OSD.pixelDensityRatio = 1; });
afterAll(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const drain = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

describe('live GPU buffer sizing', () => {
  const world = { x: -53760, y: -31744, width: 107520, height: 73728 };
  const grid = (pixelWidth: number, pixelHeight: number, scale = 1) => ({
    x: -31248, y: -12288, width: pixelWidth * scale, height: pixelHeight * scale,
    scale, pixelWidth, pixelHeight,
  });

  it('keeps a bounded touch buffer across pinch levels and reaches native detail', () => {
    for (const screen of [{ x: 390, y: 586 }, { x: 1024, y: 768 }]) {
      const sizes = new Set<string>();
      for (const pitch of [12, 5.97, 4, 2.01, 1.5, 1, .25]) {
        const area = { x: -178.5, y: 4510.5, width: screen.x * pitch, height: screen.y * pitch };
        const { scale, pixelWidth, pixelHeight } = touchTerrainGrid(area, screen, 3)!;
        sizes.add(pixelWidth + '/' + pixelHeight);
        expect(pixelWidth * pixelHeight).toBeLessThan(2 * 1024 * 1024);
        expect(pixelWidth * scale).toBeGreaterThanOrEqual(area.width + scale);
        expect(pixelHeight * scale).toBeGreaterThanOrEqual(area.height + scale);
        if (pitch <= 1) expect(scale).toBe(1);
      }
      expect(sizes.size).toBe(1);
    }
  });

  it('keeps the overview sharp with a secondary touch device and bounds the primary touch grid', () => {
    const screen = { x: 1856, y: 2004 }, pitch = 2 ** 16.31 / screen.x;
    const area = { x: -48000, y: -51000, width: screen.x * pitch, height: screen.y * pitch };
    const view = { getBounds: () => area, getContainerSize: () => screen,
      deltaPixelsFromPointsNoRotate: () => ({ x: 1 / pitch }) };
    const previous = window.matchMedia, nav = navigator;
    let coarse = false;
    vi.stubGlobal('navigator', { maxTouchPoints: 10, hardwareConcurrency: 8 });
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === '(any-pointer: coarse)' || coarse }));
    try {
      expect(planInstantTerrainViewport(view, world)!.scale).toBe(32);
      expect(new TerrainFrameCache(8192, () => {}).budget).toBe(4 * 1024 * 1024);
      coarse = true;
      const grid = touchTerrainGrid(area, screen, 1)!;
      expect(planInstantTerrainViewport(view, world)!.scale).toBe(grid.scale);
      expect(grid.scale).toBeLessThan(2 * pitch);
      expect(grid.pixelWidth * grid.pixelHeight).toBeLessThan(2 * 1024 * 1024);
    } finally { vi.stubGlobal('navigator', nav); vi.stubGlobal('matchMedia', previous); }
  });

  it('reuses a prior surface without resampling or clipping a negative-position camera', () => {
    const desired = grid(1430, 835, 8);
    const reused = fitLiveTerrainBuffer(desired, grid(1491, 902, 11), world);
    expect(reused).toEqual(grid(1491, 902, 8));
    const smaller = fitLiveTerrainBuffer(desired, grid(2048, 1600), world);
    expect(smaller).toEqual(grid(1536, 896, 8));
    expect(fitLiveTerrainBuffer(desired, undefined, world)).toBe(desired);
    expect(fitLiveTerrainBuffer(smaller, smaller, world)).toBe(smaller);
    const desktop = grid(3328, 1920);
    expect(fitLiveTerrainBuffer(grid(3200, 1824), desktop, world, 8 * 1024 * 1024)).toEqual(desktop);
  });

  it('never grows through a world edge or across the live buffer budget', () => {
    const prior = grid(2048, 1200);
    const current = grid(1025, 513, 3);
    const edge = { ...world, width: current.x - world.x + current.width + 1 };
    expect(fitLiveTerrainBuffer(current, prior, edge)).toEqual(grid(1025, 576, 3));
    const corner = { ...edge, height: current.y - world.y + current.height };
    expect(fitLiveTerrainBuffer(current, prior, corner)).toBe(current);
    for (const keep of [grid(3840, 2160), grid(1201, 201), grid(1025, 707, 1.25), grid(2070, 2010)])
      expect(fitLiveTerrainBuffer(keep, prior, world)).toBe(keep);
  });

  it('keeps the complete logical rectangle and exact sampling pitch through a zoom sweep', () => {
    let previous = grid(1920, 1080);
    for (let i = 0; i < 160; i++) {
      const current = grid(256 + i * 12, 256 + i * 7, i % 31 + 1);
      const next = fitLiveTerrainBuffer(current, previous, world);
      expect([next.x, next.y, next.scale]).toEqual([current.x, current.y, current.scale]);
      expect(next.width).toBe(next.pixelWidth * current.scale);
      expect(next.height).toBe(next.pixelHeight * current.scale);
      expect(next.width).toBeGreaterThanOrEqual(current.width);
      expect(next.height).toBeGreaterThanOrEqual(current.height);
      expect(next.width).toBeLessThanOrEqual(current.width * 1.125);
      expect(next.height).toBeLessThanOrEqual(current.height * 1.125);
      previous = next;
    }
  });
});

function fixture(bounds = { x: -1000, y: -1000, width: 2000, height: 2000 }, maxRetainedPixels?: number,
  options: Pick<Parameters<typeof createInstantTerrainViewport>[0], 'padNavigation' | 'cacheWideWorld' | 'restoreFrame' | 'preloadZoom' | 'liveFrame' | 'liveReady' | 'openLive' | 'openingFrame' | 'cachedLiveFrame' | 'liveCache'> & { realCamera?: boolean; display?: boolean } = {}) {
  OSD.pixelDensityRatio = 1;
  const viewer: any = new OSD.EventSource(), world: any = new OSD.EventSource();
  const items: any[] = [], canvas = createCanvas(32, 24), lifetime = new AbortController();
  let area = new OSD.Rect(0, 0, 32, 24), angle = 0, flip = false, version = 0;
  const viewport = options.realCamera ? new OSD.Viewport({
    containerSize: new OSD.Point(32, 24), contentSize: new OSD.Point(bounds.width, bounds.height), degrees: 0,
  }) : {
    getBounds: () => area.rotate(-angle),
    getBoundsWithMargins: () => area.rotate(-angle),
    getBoundsNoRotate: () => area,
    getCenter: () => area.getCenter(),
    getRotation: () => angle,
    getFlip: () => flip,
    getZoom: () => 1 / area.width,
    getContainerSize: () => new OSD.Point(32, 24),
    deltaPixelsFromPointsNoRotate: (point: any) => point.times(32 / area.width),
    pixelFromPoint: (point: any) => point.rotate(angle, area.getCenter()).minus(area.getTopLeft()).times(32 / area.width),
    pixelFromPointNoRotate: (point: any) => point.minus(area.getTopLeft()).times(32 / area.width),
    viewportToViewerElementRectangle: (rect: any) => new OSD.Rect((rect.x - area.x) * 32 / area.width,
      (rect.y - area.y) * 32 / area.width, rect.width * 32 / area.width, rect.height * 32 / area.width),
  };
  Object.assign(world, {
    getItemCount: () => items.length, getItemAt: (i: number) => items[i], ensureTilesUpToDate() {},
  });
  Object.assign(viewer, { world, viewport, forceRedraw: vi.fn(), isAnimating: () => false,
    tileCache: new OSD.TileCache({ maxImageCacheCount: 20 }), tileRetryMax: 0 });
  if (options.realCamera) {
    viewport.viewer = viewer;
    viewport.panTo(new OSD.Point(0, 0), true);
    viewport.zoomTo(1 / 320, null, true);
    viewport.update();
  }
  const drawer = Object.create(OSD.CanvasDrawer.prototype);
  const target = options.display ? document.createElement('canvas') : canvas;
  if (target instanceof HTMLCanvasElement) {
    target.width = canvas.width; target.height = canvas.height;
    const parent = document.createElement('div'); parent.append(target); document.body.append(parent);
    cleanups.push(() => parent.remove());
  }
  Object.assign(drawer, { _renderingTarget: target, context: canvas.getContext('2d'),
    sketchCanvas: null, sketchContext: null, viewport, viewer, _imageSmoothingEnabled: false,
    options: { usePrivateCache: false }, getDataToDraw: (tile: any) => tile.pixels });
  viewer.drawer = drawer;
  const originalDraw = drawer._drawTiles;
  const renders: Array<{ plan: InstantTerrainViewportPlan; signal: AbortSignal; resolve: (image: any) => void; reject: (error: unknown) => void }> = [];
  const failure = vi.fn(), firstPaint = vi.fn();
  const renderFrame = vi.fn((plan: InstantTerrainViewportPlan, signal: AbortSignal) =>
    new Promise<any>((resolve, reject) => renders.push({ plan, signal, resolve, reject })));
  const layer = createInstantTerrainViewport({ viewer, bounds, signal: lifetime.signal,
    renderFrame, firstPaint, onFailure: failure, revision: () => version, maxRetainedPixels, ...options });
  function attach(source: any = layer.source) {
    const item = new OSD.TiledImage({ source, viewer, viewport, drawer, tileCache: viewer.tileCache,
      imageLoader: new OSD.ImageLoader({ jobLimit: 2 }), width: source.width, x: bounds.x, y: bounds.y,
      immediateRender: true, maxTilesPerFrame: 16, discardLevelsBelowDownsampleRatio: 1, ajaxHeaders: {} });
    item.getDrawer = () => drawer;
    items.push(item);
    world.raiseEvent('add-item', { item });
    return item;
  }
  const item = attach();
  function image(index = renders.length - 1, color = '#e04020') {
    const request = renders[index], pixels: any = createCanvas(request.plan.pixelWidth, request.plan.pixelHeight);
    const ctx = pixels.getContext('2d');
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, pixels.width, pixels.height);
    pixels.close = vi.fn();
    request.resolve(pixels);
    return pixels;
  }
  function navigate(x: number, width = area.width, rotation = angle, event = 'viewport-change', y = area.y) {
    area = new OSD.Rect(x, y, width, width * 24 / 32);
    angle = rotation;
    viewer.raiseEvent(event, {});
  }
  cleanups.push(() => { lifetime.abort(); for (const tracked of [...items]) tracked.source.destroy(); viewer.raiseEvent('before-destroy', {}); });
  return { viewer, world, canvas, viewport, drawer, originalDraw, lifetime, layer, item, items, attach,
    renders, renderFrame, firstPaint, failure, image, navigate,
    revise: () => { version++; layer.refresh(); },
    setFlip: (value: boolean) => { flip = value; viewer.raiseEvent('flip', {}); },
    remove: (removed: any) => { removed.destroy(); items.splice(items.indexOf(removed), 1); world.raiseEvent('remove-item', { item: removed }); },
    draw: () => drawer.draw(items),
    pixel: (x: number, y: number) => [...canvas.getContext('2d').getImageData(x, y, 1, 1).data],
  };
}

describe('direct viewport terrain with installed OSD and native canvas', () => {
  function restoring(direct = true) {
    const saved = document.createElement('img'), canvas = document.createElement('canvas');
    const plan = { x: -2, y: -2, scale: 1, width: 36, height: 28, pixelWidth: 36, pixelHeight: 28 };
    const current = vi.fn(() => true);
    let linked = false, ready!: () => void, fence!: () => void;
    const compile = new Promise<void>(resolve => { ready = resolve; });
    const drawn = new Promise<void>(resolve => { fence = resolve; });
    const f = fixture(undefined, undefined, {
      display: true, liveReady: () => direct && linked, liveFrame: () => canvas,
      openingFrame: async () => ({ image: saved, plan, current }),
      openLive: async submit => {
        await compile;
        if (!direct) return false;
        linked = true;
        const ok = submit();
        await drawn;
        return ok;
      },
    });
    return { ...f, saved, canvas, current, ready, fence, plan };
  }
  it('uses only matching, drawn terrain with current artwork, then swaps to the live camera after the fence', async () => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    const f = restoring();
    Object.assign(f.world, { draw: vi.fn(f.draw), update: vi.fn() });
    f.viewer.isOpen = () => true;
    await drain();
    expect(f.firstPaint).not.toHaveBeenCalled();
    // Firefox can stop issuing animation frames while linking.
    await vi.advanceTimersByTimeAsync(0);
    expect(f.world.draw).toHaveBeenCalledOnce();
    expect(f.firstPaint).toHaveBeenCalledExactlyOnceWith(f.saved);
    expect(f.saved.isConnected).toBe(true);
    expect(f.saved.style.transform).toContain('-2');
    expect(f.layer.source.canPresentTerrain()).toBe(true);
    f.navigate(1); f.draw();
    expect(f.saved.style.transform).toContain('-3');
    f.ready(); await drain(); f.draw();
    expect(f.canvas.isConnected).toBe(false);
    expect(f.saved.isConnected).toBe(true);
    f.fence(); await drain(); f.draw();
    expect(f.saved.isConnected).toBe(false);
    expect(f.canvas.isConnected).toBe(true);
    expect(f.firstPaint).toHaveBeenCalledOnce();
    expect(f.renderFrame).not.toHaveBeenCalled();
  });

  it('keeps a usable plane until a rejected direct backend gets its fallback frame', async () => {
    const f = restoring(false);
    await drain(); f.draw(); await drain();
    expect(f.saved.isConnected).toBe(true);
    f.ready(); await drain(); f.draw(); await drain();
    expect(f.saved.isConnected).toBe(true);
    expect(f.renders).toHaveLength(1);
    f.image(); await drain(); f.draw(); await drain();
    expect(f.saved.isConnected).toBe(false);
    expect(f.firstPaint).toHaveBeenCalledOnce();
    expect(f.failure).not.toHaveBeenCalled();
  });

  it('reports incomplete terrain only beyond a saved camera and clears the wait on reversal and live paint', async () => {
    const f = restoring();
    const waiting: boolean[] = [];
    f.viewer.addHandler('terrain-camera-pending', ({ pending }: { pending: boolean }) => waiting.push(pending));
    await drain();
    f.draw(); await drain();
    f.navigate(13); f.draw(); f.draw();
    expect(f.layer.source.canPresentTerrain()).toBe(false);
    expect(f.layer.source.waitingForTerrain()).toBe(true);
    f.navigate(0); f.draw();
    expect(f.layer.source.canPresentTerrain()).toBe(true);
    f.navigate(0, 65); f.draw();
    expect(f.saved.isConnected).toBe(false);
    expect(waiting).toEqual([true, false, true]);
    f.ready(); f.fence(); await drain(); f.draw();
    expect(f.layer.source.canPresentTerrain()).toBe(true);
    expect(f.canvas.isConnected).toBe(true);
    expect(waiting).toEqual([true, false, true, false]);
  });

  it.each(['revision', 'loss'])('retires a promoted camera on %s and clears loading on cancellation', async cause => {
    const f = restoring(), pending = vi.fn();
    f.viewer.addHandler('terrain-camera-pending', pending);
    await drain(); f.draw(); await drain();
    if (cause === 'revision') f.revise();
    else f.saved.dispatchEvent(new Event('webglcontextlost'));
    f.draw();
    expect(f.saved.isConnected).toBe(false);
    expect(f.layer.source.canPresentTerrain()).toBe(false);
    expect(pending.mock.calls.at(-1)?.[0].pending).toBe(true);
    f.lifetime.abort();
    expect(pending.mock.calls.at(-1)?.[0].pending).toBe(false);
    expect(f.failure).not.toHaveBeenCalled();
  });

  it.each(['stale', 'revision', 'coverage', 'scale', 'moved', 'aborted'])('discards a %s opening plane before adoption', async reason => {
    const f = restoring();
    await drain();
    if (reason === 'stale') f.current.mockReturnValue(false);
    if (reason === 'revision') f.revise();
    if (reason === 'coverage') f.plan.width = 33;
    if (reason === 'scale') f.plan.scale = 2;
    if (reason === 'moved') f.navigate(12);
    if (reason === 'aborted') f.lifetime.abort();
    f.draw(); await drain();
    expect(f.firstPaint).not.toHaveBeenCalled();
    expect(f.saved.isConnected).toBe(false);
    f.ready(); f.fence(); await drain(); f.draw(); await drain();
    if (reason === 'aborted') expect(f.firstPaint).not.toHaveBeenCalled();
    else expect(f.firstPaint).toHaveBeenCalledExactlyOnceWith(f.canvas);
  });

  it('presents the prepared terrain after attachment even when the initial camera never moves', async () => {
    const canvas = document.createElement('canvas');
    const submissions: { connected: boolean; plan: InstantTerrainViewportPlan }[] = [];
    const f = fixture(undefined, undefined, {
      display: true, liveReady: () => true, openLive: async submit => submit(),
      liveFrame(plan) {
        submissions.push({ connected: canvas.isConnected, plan });
        return canvas;
      },
    });
    await drain();
    expect(submissions.map(s => s.connected)).toEqual([false]);
    f.draw(); await drain();
    expect(submissions.map(s => s.connected)).toEqual([false, true]);
    expect(submissions[1].plan).toBe(submissions[0].plan);
    expect(f.firstPaint).toHaveBeenCalledExactlyOnceWith(canvas);
    f.draw(); f.draw();
    expect(submissions).toHaveLength(2);
    expect(f.renderFrame).not.toHaveBeenCalled();
  });

  it('repaints a restored live background at rest and releases the listener on seed change', async () => {
    const terrain = document.createElement('canvas');
    const f = fixture(undefined, undefined, {
      display: true, liveReady: () => true, liveFrame: () => terrain, openLive: async submit => submit(),
    });
    await drain(); f.draw(); await drain();
    const background = terrain.previousElementSibling!;
    expect(background).toBeInstanceOf(HTMLCanvasElement);
    expect(restingSurfaces(f.drawer)?.background).toBe(background);
    background.dispatchEvent(new Event('contextlost'));
    f.draw();
    expect(restingSurfaces(f.drawer)).toBeUndefined();
    expect(mapSurfaceSnapshot(f.drawer)).toBeUndefined();
    f.viewer.forceRedraw.mockClear();
    background.dispatchEvent(new Event('contextrestored'));
    expect(f.viewer.forceRedraw).toHaveBeenCalledOnce();
    expect(restingSurfaces(f.drawer)).toBeUndefined();
    f.draw();
    expect(restingSurfaces(f.drawer)?.background).toBe(background);
    expect(mapSurfaceSnapshot(f.drawer)).toBeTypeOf('function');
    f.layer.source.destroy();
    f.viewer.forceRedraw.mockClear();
    background.dispatchEvent(new Event('contextrestored'));
    expect(f.viewer.forceRedraw).not.toHaveBeenCalled();
  });

  it('keeps a complete draw during a material jump and releases it on completion or timeout', async () => {
    const terrain = document.createElement('canvas');
    const f = fixture(undefined, undefined, {
      display: true, liveReady: () => true, liveFrame: () => terrain, openLive: async submit => submit(),
    });
    await drain(); f.draw(); await drain();
    const transform = terrain.style.transform;
    const before = restingSurfaces(f.drawer)?.plan?.x;
    vi.useFakeTimers();
    try {
      const release = holdTerrainForJump(f.viewer)!;
      f.navigate(400); f.draw();
      expect(terrain.style.transform).toBe(transform);
      expect(restingSurfaces(f.drawer)).toBeUndefined();
      release(); f.draw();
      expect(restingSurfaces(f.drawer)?.terrain).toBe(terrain);
      expect(restingSurfaces(f.drawer)?.plan?.x).not.toBe(before);
      holdTerrainForJump(f.viewer);
      vi.advanceTimersByTime(130);
      expect(restingSurfaces(f.drawer)?.terrain).toBe(terrain);
    } finally { vi.useRealTimers(); }
  });

  it('presents the first complete camera directly on its live grid after artwork is ready', async () => {
    const canvas = document.createElement('canvas');
    let ready!: () => void;
    const start = vi.fn((submit: () => boolean) => {
      expect(submit()).toBe(true);
      return new Promise<boolean>(resolve => { ready = () => resolve(true); });
    });
    const live = vi.fn((plan: InstantTerrainViewportPlan) => {
      canvas.width = plan.pixelWidth; canvas.height = plan.pixelHeight;
      return canvas;
    });
    const f = fixture(undefined, undefined, { display: true, liveReady: () => true, liveFrame: live, openLive: start });
    await drain();
    f.draw(); await drain();
    expect(f.firstPaint).not.toHaveBeenCalled();
    expect(f.layer.source.canPresentTerrain()).toBe(false);
    f.navigate(-500, 80);
    ready(); await drain();
    f.draw(); await drain();
    expect(live.mock.calls.at(-1)![0].x).toBeLessThanOrEqual(-500);
    expect(f.layer.source.canPresentTerrain()).toBe(true);
    expect(f.firstPaint).toHaveBeenCalledExactlyOnceWith(canvas);
    expect(f.renderFrame).not.toHaveBeenCalled();
    const n = live.mock.calls.length;
    f.draw(); await drain();
    expect(live).toHaveBeenCalledTimes(n);
  });

  it('projects the first visit to a distant area on the current draw and keeps its artwork above the world', async () => {
    const gpu = document.createElement('canvas');
    const liveFrame = vi.fn((plan: InstantTerrainViewportPlan) => {
      gpu.width = plan.pixelWidth; gpu.height = plan.pixelHeight;
      return gpu;
    });
    const f = fixture(undefined, undefined, { display: true, liveReady: () => true, liveFrame });
    await drain(); f.image(); await drain(); f.draw(); await drain();
    f.navigate(-890, 64, 0, 'pan', 415);
    f.draw();
    const plan = liveFrame.mock.calls.at(-1)![0];
    // This viewport spans 64 world pixels across 32 device pixels. Each
    // sample already covers a physical display pixel at this camera.
    expect(plan.scale).toBe(2);
    expect(plan.x).toBeLessThanOrEqual(-890);
    expect(plan.x + plan.width).toBeGreaterThanOrEqual(-826);
    expect(plan.y).toBeLessThanOrEqual(415);
    expect(plan.y + plan.height).toBeGreaterThanOrEqual(463);
    expect(f.drawer.canvas.previousSibling).toBe(gpu);
    expect(gpu.previousSibling).toBeInstanceOf(HTMLCanvasElement);
    expect(f.renderFrame).toHaveBeenCalledTimes(1);
    const submitted = liveFrame.mock.calls.length;
    f.navigate(-886, 64, 0, 'pan', 417); f.draw();
    expect(liveFrame).toHaveBeenCalledTimes(submitted);
    f.navigate(-886, 60, 0, 'zoom', 417); f.draw();
    expect(liveFrame.mock.calls.at(-1)![0].scale).toBe(1);
    expect(f.viewport.getBounds(true).x).toBe(-886);
    f.layer.source.destroy();
    expect(gpu.parentElement).toBeNull();
    expect(f.drawer.canvas.previousSibling).toBeNull();
  });

  it('looks ahead along the POI route without making its transient grid the final camera', async () => {
    const canvas = document.createElement('canvas');
    const liveFrame = vi.fn((plan: InstantTerrainViewportPlan) => {
      canvas.width = plan.pixelWidth;
      canvas.height = plan.pixelHeight;
      return canvas;
    });
    const f = fixture(undefined, undefined, { display: true, liveReady: () => true, liveFrame });
    await drain(); f.image(); await drain(); f.draw(); await drain();
    const flight = beginPOIFlight(f.viewer, { x: 0, y: 0, zoom: 1 / 32 });
    flight.lookAhead({ x: 0, y: 0, zoom: 1 / 64 });
    f.navigate(-480, 960, 0, 'zoom', -360);
    f.draw();
    const moving = f.layer.getLivePlan()!;
    expect(moving.inFlight).toBe(true);
    expect(moving.scale).toBeLessThan(30);
    expect(moving.x).toBeLessThanOrEqual(-480);
    expect(moving.x + moving.width).toBeGreaterThanOrEqual(480);
    const draws = liveFrame.mock.calls.length;
    f.navigate(-464, 928, 0, 'zoom', -348);
    f.draw();
    expect(liveFrame).toHaveBeenCalledTimes(draws);
    flight.end();
    f.draw();
    expect(f.layer.getLivePlan()?.scale).toBe(29);
    expect(f.layer.getLivePlan()?.inFlight).toBeUndefined();
  });

  it('returns to the same sampling grid after a small zoom even with a denser live and cached frame', async () => {
    const canvas = document.createElement('canvas');
    let cached: InstantTerrainViewportPlan | undefined;
    const liveFrame = vi.fn((plan: InstantTerrainViewportPlan) => {
      canvas.width = plan.pixelWidth;
      canvas.height = plan.pixelHeight;
      return canvas;
    });
    const cachedLiveFrame = vi.fn(() => cached);
    const f = fixture(undefined, undefined, { display: true, liveReady: () => true, liveFrame, cachedLiveFrame });
    await drain(); f.image(); await drain(); f.draw(); await drain();
    f.navigate(-480, 960, 0, 'zoom', -360); f.draw();
    const original = f.layer.getLivePlan()!;
    expect(original.scale).toBe(30);
    f.navigate(-464, 928, 0, 'zoom', -348); f.draw();
    cached = f.layer.getLivePlan()!;
    expect(cached.scale).toBe(29);
    const submitted = liveFrame.mock.calls.length;
    const bounds = f.viewport.getBoundsNoRotate;
    f.viewport.getBoundsNoRotate = (current: boolean) => current ? bounds() : new OSD.Rect(-496, -372, 992, 744);
    f.navigate(-480, 960, 0, 'zoom', -360); f.draw();
    expect(liveFrame).toHaveBeenCalledTimes(submitted);
    f.viewport.getBoundsNoRotate = bounds;
    cachedLiveFrame.mockClear();
    f.navigate(-480, 960, 0, 'zoom', -360); f.draw();
    expect(cachedLiveFrame).toHaveBeenCalledOnce();
    expect(f.layer.getLivePlan()).toEqual(original);
    expect(liveFrame).toHaveBeenCalledTimes(submitted + 1);
    f.draw();
    expect(liveFrame).toHaveBeenCalledTimes(submitted + 1);
  });

  it('returns to the same overview margins even if another cached view at that scale covers it', async () => {
    const canvas = document.createElement('canvas');
    let cached: InstantTerrainViewportPlan | undefined;
    const f = fixture({ x: -53760, y: -31744, width: 107520, height: 73728 }, undefined, {
      display: true, liveReady: () => true, liveFrame: () => canvas, cachedLiveFrame: () => cached,
    });
    await drain(); f.image(); await drain(); f.draw(); await drain();
    f.viewport.getContainerSize = () => new OSD.Point(1856, 2004);
    function view(y: number, zoom = 1631) {
      const width = 2 ** (zoom / 100), height = width * 2004 / 1856;
      f.viewport.getBounds = f.viewport.getBoundsNoRotate = () =>
        new OSD.Rect(-7833 - width / 2, y - height / 2, width, height);
      f.draw();
      return f.layer.getLivePlan()!;
    }
    const original = view(-7867);
    cached = view(2000);
    expect(cached.pixelHeight).toBeGreaterThan(original.pixelHeight);
    view(3910, 1060);
    expect(view(-7867)).toEqual(original);
    cached = undefined;
    view(3910, 1060);
    expect(view(-7867)).toEqual(original);
  });

  it.each(['normal', 'reversal', 'replacement', 'limited', 'allocation failure'] as const)(
    'keeps the resting grid and cache order through a wide outward zoom with %s', async scenario => {
      const world = { x: -53760, y: -31744, width: 107520, height: 73728 };
      async function replay(padding: boolean) {
        const makeCache = () => new TerrainFrameCache(scenario === 'limited' ? 4096 : 8192, () => {});
        let cache = makeCache();
        const gpu = document.createElement('canvas');
        const frames: InstantTerrainViewportPlan[] = [];
        let temporary = 0;
        const f = fixture(world, undefined, {
          display: true, liveReady: () => true,
          liveCache: () => padding ? cache : undefined,
          cachedLiveFrame: (area, scale) => cache.covering(area, scale),
          liveFrame(plan: InstantTerrainViewportPlan & { temporaryView?: boolean }) {
            if (plan.temporaryView) {
              temporary++;
              if (scenario === 'allocation failure') throw Error('Insufficient optional capacity');
            } else {
              const slot = cache.reserve(plan);
              if (slot) slot.texture = {} as WebGLTexture;
            }
            gpu.width = plan.pixelWidth; gpu.height = plan.pixelHeight;
            return gpu;
          },
        });
        await drain(); f.image(); await drain(); f.draw(); await drain();
        f.viewer.zoomPerScroll = 1.2;
        f.viewport.getContainerSize = () => new OSD.Point(3840, 2160);
        function view(width: number, target = width) {
          const box = (w: number) => new OSD.Rect(-w / 2, -w * 9 / 32, w, w * 9 / 16);
          f.viewport.getBounds = f.viewport.getBoundsNoRotate = (current: boolean) => box(current ? width : target);
          f.draw();
          frames.push(f.layer.getLivePlan()!);
        }
        view(70500);
        view(94400, 98400);
        view(96000, 98400);
        if (scenario === 'replacement') { cache.clear(); cache = makeCache(); }
        if (scenario === 'reversal') view(93500, 82500);
        view(scenario === 'reversal' ? 82500 : 98400);
        view(70500);
        view(98400);
        expect(f.failure).not.toHaveBeenCalled();
        f.lifetime.abort();
        return { frames, temporary };
      }
      const control = await replay(false), padded = await replay(true);
      expect(padded.temporary).toBe(scenario === 'limited' ? 0 : 1);
      for (const [i, frame] of padded.frames.entries()) expect(frame.scale).toBeLessThanOrEqual(control.frames[i].scale);
      expect(padded.frames.slice(-3)).toEqual(control.frames.slice(-3));
    });

  function frameClock() {
    let now = 2000;
    const osdTime = vi.spyOn(OSD, 'now').mockImplementation(() => now);
    const frameTime = vi.spyOn(performance, 'now').mockImplementation(() => now);
    cleanups.push(() => { osdTime.mockRestore(); frameTime.mockRestore(); });
    return () => { now += 16; };
  }

  it('follows an unmodified OpenSeadragon camera through wheel reversals, pinch, drag and seed retirement', async () => {
    const tick = frameClock();
    const f = fixture(undefined, 0, { realCamera: true });
    const vp = f.viewport;
    const native = new OSD.Viewport({ containerSize: new OSD.Point(32, 24), contentSize: new OSD.Point(2000, 2000), degrees: 0 });
    native.panTo(new OSD.Point(0, 0), true);
    native.zoomTo(1 / 320, null, true);
    native.update();
    await drain(); f.image(); await drain(); f.draw(); await drain();
    const methods = () => {
      for (const name of ['zoomBy', 'zoomTo', 'panTo', 'update', 'getZoom', 'getCenter'])
        expect(vp[name]).toBe(native[name]);
      expect(vp.zoomSpring.update).toBe(native.zoomSpring.update);
    };
    methods();
    async function frames(count: number) {
      for (let i = 0; i < count; i++) {
        tick(); native.update(); vp.update(); f.draw(); await drain();
        for (const current of [true, false]) {
          expect(vp.getZoom(current)).toBe(native.getZoom(current));
          expect(vp.getCenter(current).distanceTo(native.getCenter(current))).toBeLessThan(1e-9);
        }
      }
    }
    async function wheel(scroll: number, cursor: any) {
      f.viewer.raiseEvent('canvas-scroll', { scroll, position: cursor });
      for (const camera of [native, vp]) camera.zoomBy(1.5 ** scroll, camera.pointFromPixel(cursor, true));
      await frames(3);
    }
    await wheel(1, new OSD.Point(25, 8));
    await wheel(-1, new OSD.Point(7, 18));
    f.viewer.raiseEvent('canvas-pinch', {});
    for (const camera of [native, vp]) camera.zoomTo(1 / 64, camera.pointFromPixel(new OSD.Point(12, 7), true), true);
    await frames(1);
    f.viewer.raiseEvent('canvas-press', {});
    for (const camera of [native, vp]) camera.panTo(new OSD.Point(-310, 220));
    await frames(2);
    for (const camera of [native, vp]) camera.zoomBy(2);
    await frames(2);
    f.lifetime.abort();
    methods();
    await frames(5);
  });

  it('finishes a subpixel zoom on the next OSD tick with the same cursor anchor', async () => {
    const tick = frameClock(), f = fixture(undefined, 0, { realCamera: true });
    await drain(); f.image(); await drain(); f.draw(); await drain();
    const vp = f.viewport, cursor = new OSD.Point(22, 8);
    const anchor = vp.pointFromPixel(cursor, true);
    vp.zoomBy(1.005, anchor);
    tick(); vp.update();
    const zoom = vp.getZoom(true), target = vp.getZoom(false);
    expect(zoom).not.toBe(target);
    f.viewer.raiseEvent('viewport-change', {});
    expect(vp.getZoom(true)).toBe(zoom);
    tick(); vp.update();
    expect(vp.getZoom(true)).toBe(target);
    expect(vp.pixelFromPoint(anchor, true).distanceTo(cursor)).toBeLessThan(1e-9);
  });

  it('requests the destination resolution first for an immediate zoom and reuses it on return', async () => {
    const tick = frameClock(), f = fixture(undefined, undefined, { realCamera: true });
    const vp = f.viewport;
    await drain(); f.image(); await drain(); f.draw(); await drain();
    const destination = 1 / 32;
    vp.zoomTo(destination, null, true);
    expect(vp.getZoom(true)).toBe(destination);
    await drain();
    expect(f.renders.at(-1)!.plan).toMatchObject({ x: -16, width: 32, scale: 1 });
    f.image(undefined, '#ca5020'); await drain(); tick(); vp.update(); f.draw(); await drain();
    expect(vp.getZoom(true)).toBe(destination);
    vp.zoomTo(1 / 320, null, true); tick(); vp.update(); f.draw(); await drain();
    const calls = f.renders.length;
    vp.zoomTo(destination, null, true); tick(); vp.update(); f.draw(); await drain();
    expect(vp.getZoom(true)).toBe(destination);
    expect(f.renders).toHaveLength(calls);
  });

  it('accepts a pan immediately and discards a late render from the old camera', async () => {
    const f = fixture(undefined, 0, { realCamera: true });
    const vp = f.viewport;
    await drain(); f.image(undefined, '#ca5020'); await drain(); f.draw();
    vp.panTo(new OSD.Point(-500, -500), true); vp.update(); f.draw(); await drain();
    const waiting = f.renders.at(-1)!;
    const target = new OSD.Point(600, 500);
    vp.panTo(target, true); vp.update(); f.draw(); await drain();
    expect(vp.getCenter(true)).toEqual(target);
    expect(waiting.signal.aborted).toBe(true);
    const stale = f.image(f.renders.indexOf(waiting), '#ff00ff');
    await drain(); f.draw();
    expect(stale.close).toHaveBeenCalledOnce();
    expect(f.pixel(16, 12)).not.toEqual([255, 0, 255, 255]);
    f.image(undefined, '#247ec2'); await drain(); f.draw();
    expect(f.pixel(16, 12)).toEqual([36, 126, 194, 255]);
    expect(f.failure).not.toHaveBeenCalled();
  });

  it('prepares the destination cave artwork without blocking navigation on its promise', async () => {
    frameClock();
    const f = fixture(undefined, 0, { realCamera: true });
    let finish!: () => void;
    const work = new Promise<void>(resolve => { finish = resolve; });
    const edges = { setNavigation: vi.fn(), prepare: vi.fn(() => work), ready: () => false };
    const artwork = new OSD.TileSource({ width: 2000, height: 2000, tileSize: 512 });
    artwork.__worldEdgeDetail = edges;
    artwork.__drawViewport = () => true;
    f.attach(artwork);
    await drain(); f.image(); await drain(); f.draw(); await drain();
    const vp = f.viewport;
    vp.zoomTo(1 / 32, null, true); await drain();
    expect(edges.prepare).toHaveBeenCalledWith(expect.objectContaining({ left: -16, right: 16 }), 32, 24, expect.any(Function));
    expect(vp.getBounds(true).width).toBe(32);
    vp.panTo(new OSD.Point(550, -400), true);
    vp.update(); f.draw();
    expect(vp.getCenter(true)).toEqual(new OSD.Point(550, -400));
    finish(); await drain();
    f.lifetime.abort();
    expect(edges.setNavigation.mock.calls).toEqual([[true], [false]]);
  });

  it('starts preparing a drag on pan input before OSD enters its draw loop', async () => {
    const f=fixture(); await drain(); expect(f.layer.source.isInstantTerrainBusy()).toBe(true);
    f.image(); await drain(); f.draw(); await drain();
    expect(f.layer.source.isInstantTerrainBusy()).toBe(false);
    f.navigate(8,32,0,'pan'); await drain();
    expect(f.layer.source.isInstantTerrainBusy()).toBe(true);
    expect(f.renders).toHaveLength(2);
    expect(f.renders[1].plan.x).toBe(8);
    f.image(undefined,'#20c060'); await drain();
    f.viewer.raiseEvent('viewport-change',{}); f.draw(); await drain();
    expect(f.renders).toHaveLength(2);
    expect(f.pixel(31,8)).toEqual([32,192,96,255]);
    f.lifetime.abort(); expect(f.layer.source.isInstantTerrainBusy()).toBe(false);
  });

  it('draws the close-up first and preserves its cave and air during a zoom-out', async () => {
    const f = fixture({ x: -64, y: 0, width: 128, height: 96 });
    await drain();
    expect(f.renders[0].plan).toMatchObject({ x: 0, y: 0, width: 32, height: 24, scale: 1 });
    const detail = f.image(0, '#2060f0');
    detail.getContext('2d').clearRect(8, 8, 8, 8);
    await drain(); f.draw(); await drain();
    expect(f.firstPaint).toHaveBeenCalledOnce();
    f.navigate(0, 128); await drain(); f.draw();
    expect(f.pixel(1, 1)).toEqual([32, 96, 240, 255]);
    expect(f.pixel(2, 2)).toEqual([0, 0, 0, 0]);
    expect(f.pixel(12, 12)).toEqual([0, 0, 0, 0]);
    f.image(1, '#e04020'); await drain(); f.draw();
    expect(f.pixel(12, 12)).toEqual([224, 64, 32, 255]);
    expect(f.failure).not.toHaveBeenCalled();
  });

  it('keeps first-visit coverage within the decoded pixel budget across many camera changes', async () => {
    const budget = 2 * 32 * 24;
    const f = fixture({ x: -64, y: 0, width: 128, height: 96 }, budget);
    await drain(); f.image(); await drain(); f.draw(); await drain();
    for (let i = 0; i < 12; i++) {
      f.navigate(-48 + i * 4); await drain(); f.image(undefined, '#2060f0'); await drain(); f.draw();
      expect((f.layer.stats as any).retainedBytes).toBeLessThanOrEqual(budget * 4);
    }
    const last = f.renders.length;
    f.navigate(-4); await drain(); f.draw();
    expect(f.renders).toHaveLength(last);
    expect(f.pixel(30, 12)).toEqual([32, 96, 240, 255]);
  });

  it('does not add a fallback render when the initial view already covers the whole map', async () => {
    const f = fixture({ x: 0, y: 0, width: 32, height: 24 });
    await drain();
    expect(f.renders[0].plan.scale).toBe(1);
    f.image(); await drain(); f.draw(); await drain();
    expect(f.renderFrame).toHaveBeenCalledOnce();
    expect(f.firstPaint).toHaveBeenCalledOnce();
  });

  it('keeps the outgoing native pixels in place when a seed switch aborts its worker', async () => {
    const f = fixture({ x: -96, y: -32, width: 192, height: 96 });
    await drain(); f.image(0, '#2040c0'); await drain(); f.draw(); await drain();
    f.lifetime.abort();
    f.navigate(-8); f.draw();
    expect(f.pixel(16, 8)).toEqual([32, 64, 192, 255]);
    expect(f.pixel(2, 8)).toEqual([0, 0, 0, 0]);
    expect(f.renders).toHaveLength(1);
  });

  it('renders a wide world on its native grid once while the user pans through generation', async () => {
    const f = fixture({ x: -15, y: -1, width: 54, height: 25 }, 2048, { padNavigation: true, cacheWideWorld: true });
    f.navigate(0, 64); await drain();
    expect(f.renders[0].plan).toMatchObject({ x: -16, y: -2, scale: 2, pixelWidth: 28, pixelHeight: 13 });
    f.navigate(-12, 64); await drain(); f.image(); await drain(); f.draw(); await drain();
    f.navigate(-16, 64); f.draw(); await drain();
    expect(f.firstPaint).toHaveBeenCalledOnce();
    expect(f.renders).toHaveLength(1);
    expect(f.pixel(8, 4)).toEqual([224, 64, 32, 255]);
  });

  it('can pan a saved native frame without rendering it again', async () => {
    const image = createCanvas(64, 24);
    const ctx = image.getContext('2d');
    ctx.fillStyle = '#2040c0'; ctx.fillRect(0, 0, 64, 24);
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const f = fixture(undefined, undefined, { padNavigation: true, restoreFrame: async () => {
      await ready;
      return { plan: { x: 0, y: 0, width: 64, height: 24, scale: 1, pixelWidth: 64, pixelHeight: 24 }, image: image as any };
    } });
    await drain(); expect(f.renders).toHaveLength(0);
    f.navigate(8); release(); await drain(); f.draw(); await drain();
    expect(f.firstPaint).toHaveBeenCalledOnce();
    expect(f.pixel(10, 8)).toEqual([32, 64, 192, 255]);
    expect(f.renders).toHaveLength(0);
  });

  it('prepares only the latest camera after navigation during the first render', async () => {
    const f = fixture();
    await drain();
    f.navigate(10); f.navigate(20); f.navigate(100, 256);
    f.image(); await drain();
    expect(f.renders).toHaveLength(2);
    expect(f.renders[1].plan).toMatchObject({ x: 96, scale: 8 });
    f.image(); await drain(); f.draw(); await drain();
    expect(f.firstPaint).toHaveBeenCalledOnce();
    expect(f.renders).toHaveLength(2);
  });

  it('does not render an overview outside the generated map or with no retention budget', async () => {
    const outside = fixture({ x: 100, y: 0, width: 100, height: 100 });
    await drain();
    expect(outside.renderFrame).not.toHaveBeenCalled();
    outside.navigate(120); await drain();
    expect(outside.renders[0].plan.x).toBe(120);
    const unretained = fixture(undefined, 0);
    await drain();
    expect(unretained.renders[0].plan).toMatchObject({ x: 0, scale: 1 });
    unretained.image(); await drain(); unretained.draw(); await drain();
    expect(unretained.firstPaint).toHaveBeenCalledOnce();
    expect((unretained.layer.stats as any).retainedBytes).toBe(0);
  });

  it('keeps the three recent detail frames alongside the current one', async () => {
    const f = fixture();
    await drain();
    const details = [f.image()]; await drain(); f.draw(); await drain();
    for (const x of [32, 64, 96]) {
      f.navigate(x); await drain(); details.push(f.image()); await drain(); f.draw();
    }
    expect((f.layer.stats as any).retainedFrames).toBe(3);
    for (const detail of details) expect(detail.close).not.toHaveBeenCalled();
  });

  it.each([729, 8 * 1024 * 1024])('requests the visible sample grid first in a large world, budget %i', async budget => {
    const f = fixture({ x: -53760, y: -31744, width: 107520, height: 73728 }, budget, { cacheWideWorld: true });
    await drain();
    expect(f.renders[0].plan).toEqual({ x: 0, y: 0, width: 32, height: 24, pixelWidth: 32, pixelHeight: 24, scale: 1 });
  });

  it('discards an obsolete camera and cancels an unfinished reseed without publishing its pixels', async () => {
    const f = fixture({ x: -64, y: 0, width: 128, height: 96 });
    await drain(); f.revise();
    const obsolete = f.image(); await drain();
    expect(obsolete.close).toHaveBeenCalledOnce();
    expect(f.renders[1].plan.x).toBe(0);
    f.lifetime.abort();
    const late = f.image(); await drain(); f.draw();
    expect(late.close).toHaveBeenCalledOnce();
    expect(f.firstPaint).not.toHaveBeenCalled();
    expect(f.failure).not.toHaveBeenCalled();
    expect(f.renderFrame).toHaveBeenCalledTimes(2);
  });

  it('samples native world pixels through magnification and rotation, and limits the plan to map bounds', async () => {
    const f = fixture();
    await drain();
    expect(f.renders[0].plan).toMatchObject({ x: 0, y: 0, width: 32, height: 24, pixelWidth: 32, pixelHeight: 24, scale: 1 });
    OSD.pixelDensityRatio = 2;
    f.navigate(0, 16, 90);
    const plan = planInstantTerrainViewport(f.viewport, { x: 0, y: 0, width: 10, height: 10 })!;
    expect(plan).toMatchObject({ x: 2, y: 0, pixelWidth: 8, pixelHeight: 10, width: 8, height: 10, scale: 1 });
    expect(planInstantTerrainViewport(f.viewport, { x: 100, y: 100, width: 1, height: 1 })).toBeNull();
  });

  it('never enters the OSD tile loader and does not spin idle redraws', async () => {
    const f = fixture(), download = vi.spyOn(f.layer.source, 'downloadTileStart');
    await drain();
    f.item.update(true);
    expect(f.layer.source.tileExists(0, 0, 0)).toBe(false);
    expect(f.layer.source.maxLevel).toBe(0);
    expect(download).not.toHaveBeenCalled();
    expect(f.item.setDrawn()).toBe(false);
    expect(f.item.needsDraw()).toBe(false);
    f.image(); await drain();
    expect(f.firstPaint).not.toHaveBeenCalled();
    f.draw();
    expect(f.firstPaint).not.toHaveBeenCalled();
    await drain();
    expect(f.firstPaint).toHaveBeenCalledOnce();
    expect(f.pixel(12, 12)).toEqual([224, 64, 32, 255]);
    f.draw();
    expect(f.firstPaint).toHaveBeenCalledOnce();
    expect(f.renderFrame).toHaveBeenCalledOnce();
  });

  it('coalesces a moving camera to one active render plus the newest request', async () => {
    const f = fixture();
    await drain();
    for (let x = 1; x <= 100; x++) f.navigate(x);
    expect(f.renderFrame).toHaveBeenCalledOnce();
    const old = f.image(0); await drain();
    expect(f.renders).toHaveLength(2);
    expect(f.renders[1].plan.x).toBe(100);
    // Both unfinished cameras are disjoint from the one the user wants.
    f.navigate(8); f.draw();
    expect(f.pixel(0, 12)[3]).toBe(0);
    expect(f.pixel(30, 12)[3]).toBe(0);
    const second = f.image(1, '#20c060'); await drain();
    expect(old.close).toHaveBeenCalledOnce();
    expect(f.renders).toHaveLength(3);
    expect(f.renders[2].plan.x).toBe(8);
    f.image(2); await drain(); f.draw(); await drain();
    expect(f.pixel(0, 12)).toEqual([224, 64, 32, 255]);
    expect(f.firstPaint).toHaveBeenCalledOnce();
    expect(second.close).toHaveBeenCalledOnce();
    expect(f.layer.isBusy()).toBe(false);
  });

  it('keeps terrain during a zoom-out and immediately restores the native pixels and holes on return', async () => {
    const f = fixture(); await drain();
    const native = f.image(0, '#2060f0');
    native.getContext('2d').clearRect(8, 8, 8, 8);
    await drain(); f.draw(); await drain();
    f.navigate(0, 64); await drain(); f.draw();
    expect(f.pixel(2, 2)).toEqual([32, 96, 240, 255]);
    expect(f.pixel(5, 5)).toEqual([0, 0, 0, 0]);
    const broad = f.image(1, '#20c060'); await drain(); f.draw();
    expect(f.pixel(24, 8)).toEqual([32, 192, 96, 255]);
    f.navigate(0, 32); f.draw(); await drain();
    expect(f.pixel(2, 2)).toEqual([32, 96, 240, 255]);
    expect(f.pixel(10, 10)).toEqual([0, 0, 0, 0]);
    expect(f.renderFrame).toHaveBeenCalledTimes(2);
    expect(native.close).not.toHaveBeenCalled();
    expect(broad.close).not.toHaveBeenCalled();
  });

  it('keeps already drawn terrain across a sampling boundary and removes no native air', async () => {
    const f = fixture();
    f.navigate(0, 66); await drain();
    const previous = f.image(0, '#2060f0'); await drain(); f.draw(); await drain();
    expect(f.renders[0].plan.scale).toBe(2);
    f.navigate(0, 60); f.draw(); await drain();
    expect(f.pixel(8, 8)).toEqual([32, 96, 240, 255]);
    const native = f.image(1, '#20c060');
    native.getContext('2d').clearRect(0, 0, 24, 24);
    await drain(); f.draw();
    expect(f.pixel(8, 8)).toEqual([0, 0, 0, 0]);
    expect(f.pixel(22, 8)).toEqual([32, 192, 96, 255]);
    expect(previous.close).not.toHaveBeenCalled();
  });

  it('prepares actual game pixels at the resting focus before a multi-level zoom', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(undefined, 4096, { preloadZoom: true, padNavigation: true });
      f.navigate(0, 128); await drain();
      f.image(0); await drain(); f.draw(); await drain();
      await vi.advanceTimersByTimeAsync(41);
      const native = f.renders[1];
      expect(native.plan).toMatchObject({ x: 48, y: 36, width: 32, height: 24, scale: 1 });
      f.image(1, '#2060f0'); await drain();
      f.navigate(48, 32, 0, 'viewport-change', 36); f.draw(); await drain();
      expect(f.pixel(16, 8)).toEqual([32, 96, 240, 255]);
      expect(f.renders).toHaveLength(2);
      expect(native.signal.aborted).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the last complete distant view when a predicted zoom competes for its cache slot', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(undefined, 32 * 24, { preloadZoom: true });
      f.navigate(-640, 64); await drain();
      const west = f.image(0, '#2060f0');
      west.getContext('2d').clearRect(0, 0, 8, 24);
      await drain(); f.draw(); await drain();
      f.navigate(512, 64); await drain();
      f.image(1); await drain(); f.draw(); await drain();
      await vi.advanceTimersByTimeAsync(41);
      expect(f.renders[2].plan.scale).toBe(1);
      f.image(2); await drain();
      f.navigate(-640, 64); f.draw(); await drain();
      expect(f.pixel(16, 8)).toEqual([32, 96, 240, 255]);
      expect(f.pixel(3, 8)).toEqual([0, 0, 0, 0]);
      expect(f.renders).toHaveLength(3);
      expect((f.layer.stats as any).retainedBytes).toBeLessThanOrEqual(32 * 24 * 4);
    } finally { vi.useRealTimers(); }
  });

  it('uses the native OSD wheel reference point to prepare off-centre pixels', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(undefined, 4096, { preloadZoom: true });
      f.navigate(0, 128); await drain(); f.image(0); await drain(); f.draw(); await drain();
      const point = new OSD.Point(112, 48);
      f.viewer.raiseEvent('zoom', { refPoint: point });
      await vi.advanceTimersByTimeAsync(41);
      expect(f.renders[1].plan).toMatchObject({ x: 84, y: 36, width: 32, height: 24, scale: 1 });
      f.image(1, '#2060f0'); await drain();
      f.navigate(84, 32, 0, 'viewport-change', 36); f.draw(); await drain();
      expect(f.pixel(16, 8)).toEqual([32, 96, 240, 255]);
      expect(f.renders).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it('never stretches a distant view into blocks beside a native cave, even while its new render is pending', async () => {
    const f = fixture();
    f.navigate(0, 1024); await drain();
    const wide = f.image(undefined, '#a6c2d8'); await drain(); f.draw(); await drain();
    expect(f.renders[0].plan.scale).toBe(32);
    f.navigate(0, 32); f.draw(); await drain();
    expect(f.pixel(20, 8)).toEqual([0, 0, 0, 0]);
    const detail = f.image(undefined, '#2060f0');
    detail.getContext('2d').clearRect(16, 4, 8, 8);
    await drain(); f.draw(); await drain();
    f.navigate(8); f.draw(); await drain();
    expect(f.pixel(2, 8)).toEqual([32, 96, 240, 255]);
    expect(f.pixel(12, 8)).toEqual([0, 0, 0, 0]);
    expect(f.pixel(30, 8)).toEqual([0, 0, 0, 0]);
    f.navigate(0, 1024); f.draw();
    expect(f.pixel(20, 8)).toEqual([166, 194, 216, 255]);
    expect(wide.close).not.toHaveBeenCalled();
  });

  it('warms only the missing native margins and draws them immediately on a short drag', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture(undefined, 4096, { padNavigation: true, preloadZoom: true });
      await drain(); f.image(0, '#2060f0'); await drain(); f.draw(); await drain();
      for (let i = 1; i <= 4; i++) {
        await vi.advanceTimersByTimeAsync(41);
        const { plan } = f.renders[i];
        expect(plan.scale).toBe(1);
        expect(plan.x + plan.width <= 0 || plan.y + plan.height <= 0 || plan.x >= 32 || plan.y >= 24).toBe(true);
        f.image(i, '#20c060'); await drain();
      }
      await vi.advanceTimersByTimeAsync(100);
      const marginPixels = f.renders.slice(1).reduce((sum, { plan }) => sum + plan.pixelWidth * plan.pixelHeight, 0);
      expect((f.layer.stats as any).retainedBytes).toBe(marginPixels * 4);
      f.navigate(6); f.draw(); await drain();
      expect(f.pixel(31, 12)).toEqual([32, 192, 96, 255]);
      expect(f.pixel(6, 12)).toEqual([32, 96, 240, 255]);
      expect(f.renders).toHaveLength(5);
    } finally { vi.useRealTimers(); }
  });

  it('keeps the broad view through small zoom steps within a strict pixel budget', async () => {
    const f = fixture(undefined, 32 * 24); await drain();
    const overview = f.image(); await drain();
    const detailFrames: any[] = [];
    let x = 0;
    for (const width of [28, 24, 20, 16, 12, 8]) {
      f.navigate(--x, width); // Expose one new column to exercise actual eviction.
      await drain();
      detailFrames.push(f.image()); await drain();
      expect((f.layer.stats as any).retainedBytes).toBeLessThanOrEqual(32 * 24 * 4);
      expect((f.layer.stats as any).retainedFrames).toBe(1);
    }
    expect(overview.close).not.toHaveBeenCalled();
    for (const pixels of detailFrames.slice(0, -1)) expect(pixels.close).toHaveBeenCalledOnce();
    f.navigate(0, 32); f.draw();
    expect(f.pixel(24, 12)).toEqual([224, 64, 32, 255]);
    f.remove(f.item);
    expect(overview.close).toHaveBeenCalledOnce();
    expect(detailFrames.at(-1).close).toHaveBeenCalledOnce();
    expect((f.layer.stats as any).retainedBytes).toBe(0);
  });

  it('restores the exact native frame after visiting a larger rectangle on the same sampling grid', async () => {
    const f = fixture(); await drain();
    const original = f.image(0, '#2060f0');
    original.getContext('2d').clearRect(8, 8, 8, 8);
    await drain(); f.draw();
    f.navigate(-8, 48); await drain();
    expect(f.renders[1].plan.scale).toBe(1);
    f.image(1, '#20c060'); await drain(); f.draw();
    f.navigate(0, 32); f.draw(); await drain();
    expect(f.pixel(2, 2)).toEqual([32, 96, 240, 255]);
    expect(f.pixel(10, 10)).toEqual([0, 0, 0, 0]);
    expect(f.renderFrame).toHaveBeenCalledTimes(2);
    expect(original.close).not.toHaveBeenCalled();
  });

  it('magnifies finished native pixels through repeated wheel steps', async () => {
    const f = fixture({ x: -64, y: 0, width: 128, height: 96 });
    await drain();
    const native = f.image(undefined, '#2060f0'); await drain(); f.draw(); await drain();
    const calls = f.renderFrame.mock.calls.length;
    for (const width of [24, 20, 16, 12, 8, 9.6, 20, 32]) {
      f.navigate(0, width); f.draw(); await drain();
      expect(f.pixel(16, 8)).toEqual([32, 96, 240, 255]);
      expect(f.renderFrame).toHaveBeenCalledTimes(calls);
    }
    expect(native.close).not.toHaveBeenCalled();

  });

  it('discards obsolete revisions and aborts requests while preserving the handoff frame until destroy', async () => {
    const f = fixture();
    await drain();
    f.revise();
    const obsolete = f.image(); await drain();
    expect(obsolete.close).toHaveBeenCalledOnce();
    expect(f.layer.stats.discarded).toBe(1);
    const retained = f.image(); await drain(); f.draw();
    f.navigate(1); await drain();
    const lastRequest = f.renders.at(-1)!;
    f.lifetime.abort();
    expect(lastRequest.signal.aborted).toBe(true);
    expect(retained.close).not.toHaveBeenCalled();
    f.draw();
    expect(f.pixel(0, 12)).toEqual([224, 64, 32, 255]);
    const late = f.image(); await drain();
    expect(late.close).toHaveBeenCalledOnce();
    expect(retained.close).not.toHaveBeenCalled();
    f.remove(f.item);
    expect(retained.close).toHaveBeenCalledOnce();
    expect(f.drawer._drawTiles).toBe(f.originalDraw);
    expect(f.failure).not.toHaveBeenCalled();
  });

  it('draws whole frames in layer order and retains transparent holes for the background', async () => {
    const f = fixture(); await drain();
    const pixels = f.image(), context = pixels.getContext('2d');
    context.clearRect(4, 4, 4, 4);
    const direct = (color: string, box: number[]) => {
      const source = new OSD.TileSource({ width: 2000, height: 2000, tileSize: 256 });
      source.__drawViewport = (ctx: any) => { ctx.fillStyle = color; ctx.fillRect(...box); return true; };
      source.downloadTileStart = vi.fn();
      return f.attach(source);
    };
    const background = direct('#1020f0', [0, 0, 32, 24]);
    f.items.splice(f.items.indexOf(background), 1); f.items.unshift(background);
    const marker = direct('#f0e020', [10, 10, 3, 3]);
    await drain(); f.draw();
    expect(f.pixel(5, 5)).toEqual([16, 32, 240, 255]);
    expect(f.pixel(1, 1)).toEqual([224, 64, 32, 255]);
    expect(f.pixel(11, 11)).toEqual([240, 224, 32, 255]);
    for (const item of [background, marker]) {
      item.update(true);
      expect(item.source.downloadTileStart).not.toHaveBeenCalled();
      expect(item.setDrawn()).toBe(false);
    }
    f.remove(f.item);
    expect(f.drawer._drawTiles).not.toBe(f.originalDraw);
    f.remove(background); f.remove(marker);
    expect(f.drawer._drawTiles).toBe(f.originalDraw);
  });

  it('preserves native pixels, viewport rotation, density and the CanvasDrawer flip transform', async () => {
    const f = fixture();
    await drain();
    const pixels = f.image(), ctx = pixels.getContext('2d');
    ctx.fillStyle = '#0000ff'; ctx.fillRect(0, 0, 2, 24);
    await drain();
    f.draw(); expect(f.pixel(0, 10)).toEqual([0, 0, 255, 255]);
    f.setFlip(true); f.draw();
    expect(f.pixel(31, 10)).toEqual([0, 0, 255, 255]);
    // OSD's drawer owns the persistent flip matrix. Reset that matrix before
    // changing to a rotated camera, just as a resized OSD canvas would do.
    f.drawer.context.setTransform(1, 0, 0, 1, 0, 0); f.setFlip(false);
    f.navigate(0, 32, 90); f.draw();
    expect(f.pixel(16, 0)).toEqual([224, 64, 32, 255]);
    OSD.pixelDensityRatio = 2;
    f.navigate(0, 16, 0); await drain();
    f.image(); await drain();
    expect(planInstantTerrainViewport(f.viewport, { x: 0, y: 0, width: 32, height: 24 })!.scale).toBe(1);
  });

  it('keeps a matching retained frame when the camera returns during another render', async () => {
    const f = fixture(); await drain();
    const retained = f.image(); await drain();
    f.navigate(100); await drain();
    f.navigate(0);
    const obsolete = f.image(); await drain(); f.draw();
    expect(obsolete.close).toHaveBeenCalledOnce();
    expect(retained.close).not.toHaveBeenCalled();
    expect(f.renderFrame).toHaveBeenCalledTimes(2);
    expect(f.pixel(12, 12)).toEqual([224, 64, 32, 255]);
  });

  it('clips rounded sampling overscan to map bounds', async () => {
    const f = fixture({ x: 0, y: 0, width: 5.2, height: 24 });
    await drain();
    expect(f.renders[0].plan.width).toBe(6);
    f.image(); await drain(); f.draw();
    expect(f.pixel(4, 12)).toEqual([224, 64, 32, 255]);
    expect(f.pixel(6, 12)[3]).toBe(0);
  });

  it('defers old-layer cleanup until following scene and POI layers have drawn', async () => {
    const f = fixture(); await drain();
    const source = (color: string) => {
      const value = new OSD.TileSource({ width: 2000, height: 2000, tileSize: 256 });
      value.__drawViewport = vi.fn((ctx: any) => { ctx.fillStyle = color; ctx.fillRect(0, 0, 2, 2); return true; });
      return value;
    };
    const old = f.attach(source('#202020'));
    f.items.splice(f.items.indexOf(old), 1); f.items.unshift(old);
    const marker = f.attach(source('#20f040'));
    f.firstPaint.mockImplementation(() => f.remove(old));
    f.image(); await drain(); f.draw();
    expect(marker.source.__drawViewport).toHaveBeenCalledOnce();
    expect(f.pixel(0, 0)).toEqual([32, 240, 64, 255]);
    expect(f.items).toContain(old);
    await drain();
    expect(f.items).not.toContain(old);
    expect(f.firstPaint).toHaveBeenCalledOnce();
  });

  it('does not publish a queued first-paint notification after the generation is cancelled', async () => {
    const f = fixture(); await drain();
    f.image(); await drain(); f.draw(); f.lifetime.abort(); await drain();
    expect(f.firstPaint).not.toHaveBeenCalled();
  });

  it('reports a render failure once and releases a frame on viewer destruction', async () => {
    const f = fixture(); await drain();
    const pixels = f.image(); await drain();
    f.navigate(1); await drain();
    f.renders[1].reject(new Error('GPU lost')); await drain();
    f.layer.refresh(); f.draw();
    expect(f.failure).toHaveBeenCalledOnce();
    expect(f.renderFrame).toHaveBeenCalledTimes(2);
    f.viewer.raiseEvent('before-destroy', {});
    expect(pixels.close).toHaveBeenCalledOnce();
    expect(f.drawer._drawTiles).toBe(f.originalDraw);
    expect(f.layer.source.isDisposed).toBe(true);
  });

  it('declines non-canvas drawers without mutating their drawing methods', () => {
    const original = vi.fn(), viewer = { drawer: { getType: () => 'webgl', _drawTiles: original, context: {} } };
    expect(installViewportLayerDrawing(viewer)).toBe(false);
    expect(viewer.drawer._drawTiles).toBe(original);
  });
});


it('commits a finished native region while the camera is moving and draws only resident pixels on input', async () => {
  const f = fixture(undefined, undefined, { padNavigation: true });
  await drain();
  f.navigate(40);
  const abandoned = f.image(0); await drain();
  expect(abandoned.close).toHaveBeenCalledOnce();
  const region = f.renders.at(-1)!.plan;
  expect(region.x).toBeLessThan(40);
  f.navigate(41); // The requested camera moved again before its GPU render completed.
  const detail = f.image(undefined, '#20c060'); await drain();
  f.draw(); await drain();
  expect(f.firstPaint).toHaveBeenCalledExactlyOnceWith(detail);
  expect(f.pixel(0, 8)).toEqual([32, 192, 96, 255]);
  expect(f.pixel(31, 8)).toEqual([32, 192, 96, 255]);
  f.navigate(98);
  f.draw();
  expect(f.renderFrame).toHaveBeenCalledTimes(2); // A draw callback never starts shading or copying.
  expect(f.pixel(12, 8)).toEqual([0, 0, 0, 0]);
  await drain();
  expect(f.renders).toHaveLength(3);
  f.lifetime.abort();
  const late = f.image(2); await drain();
  expect(late.close).toHaveBeenCalledOnce();
  expect(f.firstPaint).toHaveBeenCalledOnce();
  expect(f.failure).not.toHaveBeenCalled();
});

it.each(['late', 'blending', 'normal', 'retired', 'moving', 'pending-pan', 'rotating', 'waiting', 'closed', 'detached'])('draws a complete opening only for an attached stationary camera on the next task (%s)', async mode => {
  vi.useFakeTimers();
  try {
    const canvas = document.createElement('canvas');
    const f = fixture(undefined, undefined, { display: true, liveReady: () => true,
      openLive: async submit => mode === 'waiting' ? new Promise<boolean>(() => {}) : submit(), liveFrame: plan => {
        canvas.width = plan.pixelWidth; canvas.height = plan.pixelHeight;
        return canvas;
      } });
    const draw = vi.fn(f.draw);
    Object.assign(f.world, { draw, update: vi.fn() });
    f.viewer.isOpen = () => mode !== 'closed';
    f.viewer.isAnimating = () => mode === 'moving' || mode === 'blending';
    await drain();
    if (mode === 'moving' || mode === 'pending-pan')
      f.viewport.getBounds = (live = false) => new OSD.Rect(live ? 0 : 15, 0, 32, 24);
    if (mode === 'rotating')
      f.viewport.getBounds = (live = false) => new OSD.Rect(0, 0, 32, 24, live ? 0 : 15);
    expect(draw).not.toHaveBeenCalled();
    if (mode === 'normal') f.draw();
    if (mode === 'retired') f.lifetime.abort();
    if (mode === 'detached') f.items.splice(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(draw).toHaveBeenCalledTimes(['late', 'blending'].includes(mode) ? 1 : 0);
    await vi.advanceTimersByTimeAsync(70);
    expect(draw).toHaveBeenCalledTimes(['late', 'blending'].includes(mode) ? 1 : 0);
    expect(f.firstPaint).toHaveBeenCalledTimes(['late', 'normal', 'blending'].includes(mode) ? 1 : 0);
    expect(f.failure).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('clears foreground clips, transform, alpha and pixels before the next generation repaints both layers', () => {
  const top = document.createElement('canvas');
  top.width = 32; top.height = 24;
  document.createElement('div').appendChild(top);
  const output = createCanvas(32, 24).getContext('2d');
  Object.assign(output.canvas, { parentElement: top.parentElement });
  const previous = globalThis.OffscreenCanvas;
  const targets: any[] = [];
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(width: number, height: number) {
      const events = new EventTarget();
      const target = Object.assign(createCanvas(width, height), {
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        dispatchEvent: events.dispatchEvent.bind(events),
      });
      targets.push(target);
      return target;
    }
  });
  const viewport = { getZoom: () => 1 / 512, getFlip: () => false, pixelFromPoint: (p: any) => p };
  const forceRedraw = vi.fn();
  let generation = 0;
  const calls: string[] = [];
  const drawer = {
    get canvas() { return this._renderingTarget; },
    _renderingTarget: top, viewport, context: output, viewer: { viewport, forceRedraw },
    _updateImageSmoothingEnabled: (ctx: CanvasRenderingContext2D) => { ctx.imageSmoothingEnabled = false; },
    _prepareNewFrame() { this.context.clearRect(0, 0, 32, 24); },
    draw(this: any, items: any[]) {
      if (!items.length) return;
      if (this.canvas.width !== top.width) {
        this.canvas.width = 32;
        this.canvas.height = 24;
        this._updateImageSmoothingEnabled(this.context);
      }
      const ctx = this.context;
      expect(ctx.imageSmoothingEnabled).toBe(false);
      expect(ctx.globalAlpha).toBe(1);
      expect(ctx.getTransform().e).toBe(0);
      for (const item of items) {
        calls.push(item.label);
        ctx.fillStyle = item._isMarkerLayer ? '#2110f0' : '#00d8f2';
        ctx.fillRect(item._isMarkerLayer ? 28 : 12, generation, 2, 1);
      }
      ctx.save();
      ctx.translate(6, 0);
      ctx.globalAlpha = .25;
      ctx.beginPath(); ctx.rect(0, 0, 1, 1); ctx.clip();
    },
  };
  const plan = { x: 0, y: 0, width: 32, height: 24, pixelWidth: 32, pixelHeight: 24, scale: 1 };
  const draw = () => {
    const terrain = document.createElement('canvas'), source = {};
    const dispose = installTerrainDisplay({ drawer }, source, (_, attach) => {
      attach(terrain);
      return { plan, canvas: terrain, bounds: plan };
    })!;
    drawer.draw([{ source, opacity: 1 }, { source: { __pixelScenes: true }, label: 'scene', opacity: 1 },
      { source: {}, _isMarkerLayer: true, label: 'markers', opacity: 1 }]);
    return dispose;
  };
  try {
    const first = draw(), release = beginSceneTransfer(drawer);
    first();
    targets[0].dispatchEvent(new Event('contextrestored'));
    expect(forceRedraw).not.toHaveBeenCalled();
    generation++;
    const second = draw();
    release();
    expect(targets).toHaveLength(1);
    expect(calls).toEqual(['scene', 'markers', 'scene', 'markers']);
    for (const x of [12, 28]) {
      expect(output.getImageData(x, 0, 1, 1).data[3]).toBe(0);
      expect(output.getImageData(x, 1, 1, 1).data[3]).toBe(255);
    }
    targets[0].dispatchEvent(new Event('contextrestored'));
    expect(forceRedraw).toHaveBeenCalledOnce();
    second();
  } finally { vi.stubGlobal('OffscreenCanvas', previous); }
});

it.each(['lost', 'absent reset', 'failed reset', 'oversize', 'mismatch', 'unclaimed', 'wrong drawer'])(
  'retains no scratch allocation on %s', reason => {
    const drawer = {}, release = beginSceneTransfer(drawer);
    const canvas = { width: reason === 'oversize' ? 6000 : 1280, height: 1500 };
    const reset = vi.fn(() => { if (reason === 'failed reset') throw new Error('reset failed'); });
    const context = { canvas, reset: reason === 'absent reset' ? undefined : reset, isContextLost: () => reason === 'lost' };
    const eligible = ['unclaimed', 'mismatch', 'wrong drawer'].includes(reason);
    expect(retirePainter(drawer, context as any)).toBe(eligible);
    if (reason !== 'unclaimed')
      expect(takePainter(reason === 'wrong drawer' ? {} : drawer, reason === 'mismatch' ? 500 : 1280, 1500)).toBeUndefined();
    release();
    expect(takePainter(drawer, 1280, 1500)).toBeUndefined();
    if (eligible) expect(canvas.width).toBe(0);
  },
);

it('prepares the lower pass once after GPU submission without attaching or publishing an early frame', async () => {
  const transition = await import('../src/telescope/transition-backdrop');
  const prepare = vi.spyOn(transition, 'prepareTransitionBase');
  const canvas = document.createElement('canvas');
  let submit!: () => boolean, finish!: () => void;
  const f = fixture(undefined, undefined, {
    display: true, liveReady: () => true,
    liveFrame: () => canvas,
    openLive: start => { submit = start; return new Promise<boolean>(resolve => { finish = () => resolve(true); }); },
  });
  try {
    f.draw();
    expect(prepare).not.toHaveBeenCalled();
    expect(submit()).toBe(true);
    f.draw(); f.draw(); await drain();
    expect(prepare).toHaveBeenCalledOnce();
    expect(canvas.isConnected).toBe(false);
    expect(f.firstPaint).not.toHaveBeenCalled();
    expect(f.layer.source.canPresentTerrain()).toBe(false);
    expect(restingSurfaces(f.drawer)).toBeUndefined();
    finish(); await drain(); f.draw(); await drain();
    expect(prepare).toHaveBeenCalledOnce();
    expect(canvas.isConnected).toBe(true);
    expect(f.firstPaint).toHaveBeenCalledExactlyOnceWith(canvas);
  } finally { prepare.mockRestore(); }
});

it.each(['aborted', 'disposed', 'fallback', 'failed', 'never submitted'])(
  'never attaches a detached terrain or publishes it when the GPU opening is %s', async reason => {
    const transition = await import('../src/telescope/transition-backdrop');
    const prepare = vi.spyOn(transition, 'prepareTransitionBase');
    const canvas = document.createElement('canvas');
    let submit!: () => boolean, finish!: () => void;
    let live = true;
    const f = fixture(undefined, undefined, {
      display: true, liveReady: () => live, liveFrame: () => canvas,
      openLive: start => {
        submit = start;
        return new Promise<boolean>((resolve, reject) => {
          finish = () => reason === 'failed' ? reject(new Error('driver failure')) :
            resolve(reason === 'aborted' || reason === 'disposed');
        });
      },
    });
    try {
      if (reason !== 'never submitted') expect(submit()).toBe(true);
      if (reason === 'aborted') f.lifetime.abort();
      if (reason === 'disposed') f.remove(f.item);
      live = false;
      finish(); await drain();
      f.draw(); await drain();
      expect(prepare).not.toHaveBeenCalled();
      expect(canvas.isConnected).toBe(false);
      expect(f.firstPaint).not.toHaveBeenCalled();
      expect(f.layer.source.canPresentTerrain()).toBe(false);
      expect(restingSurfaces(f.drawer)).toBeUndefined();
    } finally { prepare.mockRestore(); }
  },
);
