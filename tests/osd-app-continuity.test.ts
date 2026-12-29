// @vitest-environment jsdom
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createCanvas, type Canvas } from '@napi-rs/canvas';
import { addInstantTerrain, clearInstantTerrain, applyRetainedTerrainEvent, createInstantTileSource, refreshRetainedTerrain } from '../src/telescope/instant-terrain';
import { prepareInstantTerrain } from '../src/telescope/instant-terrain-backend';
import { createInstantTerrainCooker } from '../src/telescope/instant-terrain-cooker';
import { RetainedTerrain, type StoredTerrain } from '../src/telescope/retained-terrain';
import { installTerrainAdmission } from '../src/osd-terrain-admission';
import { addBakedDZIsToOSD } from '../src/telescope/baked-dzi-loader';
vi.mock('../src/data_sources/overlays', () => ({ createOverlays: () => [] }));
vi.mock('../src/telescope/instant-terrain-backend', () => ({ usesDirectTerrainGPU: () => false, prepareInstantTerrain: vi.fn() }));
vi.mock('../src/telescope/instant-terrain-plane', () => ({ setTerrainPlane: vi.fn() }));

let OSD: any;
let AppOSD: any;
const native = new WeakMap<HTMLCanvasElement, Canvas>();
const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
const dimensions = ['width', 'height'] as const;
const descriptors = new Map<string, PropertyDescriptor>();

beforeAll(async () => {
  // Real AppOSD -> Viewer -> World -> CanvasDrawer, with native canvas pixels.
  // jsdom supplies DOM layout only; no browser or network is involved.
  for (const key of dimensions) {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, key)!;
    descriptors.set(key, descriptor);
    Object.defineProperty(HTMLCanvasElement.prototype, key, { ...descriptor,
      set(value) { descriptor.set!.call(this, value); const canvas = native.get(this); if (canvas) canvas[key] = value; },
    });
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function(this: HTMLCanvasElement) {
    let canvas = native.get(this);
    if (!canvas) {
      canvas = createCanvas(this.width || 1, this.height || 1);
      native.set(this, canvas);
      const context = canvas.getContext('2d'), draw = context.drawImage;
      context.drawImage = function(source: any, ...rest: any[]) {
        return (draw as any).call(this, native.get(source) ?? source, ...rest);
      };
    }
    return canvas.getContext('2d') as any;
  });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(256);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(256);
  OSD = (await import('openseadragon')).default;
  vi.stubGlobal('OpenSeadragon', OSD);
  vi.stubGlobal('localStorage', { getItem: () => null });
  ({ AppOSD } = await import('../src/app_osd'));
  OSD.pixelDensityRatio = 1;
  vi.spyOn(OSD, 'requestAnimationFrame').mockImplementation((callback: any) => {
    frames.set(++nextFrame, callback); return nextFrame;
  });
  vi.spyOn(OSD, 'cancelAnimationFrame').mockImplementation((id: any) => { frames.delete(id); });
});

it.each([undefined, { x: 380, y: -57, zoom: 2 ** -8.4 }])('keeps the opening camera through late mobile layout (%o)', async pos => {
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  const app = new AppOSD(mount, false), v = app.viewport;
  try {
    const world = new OSD.Rect(-17920, -31744, 36352, 73728);
    vi.spyOn(app, 'getCombinedItemsRect').mockReturnValue(world);
    vi.spyOn(app, 'open').mockImplementation(() => app.viewer.raiseEvent('open', {}));
    v.resize(new OSD.Point(412, 1));
    await app.openBaseMap('regular-main-branch', pos);
    // A temporary pan to the full world's center invalidates a camera
    // that would otherwise survive the resize.
    const centers: number[] = [];
    app.viewer.addHandler('pan', () => centers.push(v.getCenter(true).y));
    v.resize(new OSD.Point(412, 761));
    // OSD applies the ratio of old and new diagonals after the resize event.
    v.zoomTo(v.getZoom() * 2.1, null, true);
    app.viewer.raiseEvent('viewport-change', {});
    expect(app.getZoomPos()).toMatchObject(pos ?? { x: 256, y: 5120 });
    expect(v.getZoom()).toBeCloseTo(pos?.zoom ?? 761 / (412 * world.height), 12);
    if (pos) expect(centers).not.toContain(world.getCenter().y);

    app.setZoomPos({ x: 100, y: 120, zoom: 0.002 });
    v.resize(new OSD.Point(761, 412));
    const navigated = app.getZoomPos();
    app.viewer.raiseEvent('viewport-change', {});
    expect(app.getZoomPos()).toEqual(navigated);
    expect(navigated).toMatchObject({ x: 100, y: 120 });
  } finally {
    app.viewer.destroy();
    mount.remove();
  }
});

it.each([false, true])('runs real cold AppOSD frames through a slow renderer (admission=%s)', async admission => {
  const mount = document.createElement('div'); document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer;
  if (!admission) installTerrainAdmission(viewer)(); // Replay the previous production path.
  const silenceExpectedErrors = vi.spyOn(OSD.console, 'error').mockImplementation(() => {});
  const lifetime = new AbortController();
  const failed: any[] = [], started: any[] = [], finished: any[] = [];
  let active = 0, maximumActive = 0;
  const renderer = { render: (view: any, signal: AbortSignal) => {
    started.push(view); active++; maximumActive = Math.max(maximumActive, active);
    return new Promise((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); active--; reject(signal.reason); };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', cancel);
        active--; finished.push(view);
        const canvas = createCanvas(view.width, view.height), context = canvas.getContext('2d');
        context.fillStyle = '#f08020'; context.fillRect(0, 0, canvas.width, canvas.height);
        resolve(canvas);
      }, 1000);
      signal.addEventListener('abort', cancel, { once: true });
    });
  } };
  const source = createInstantTileSource({
    region: { x: -17920, y: -7168, width: 35840, height: 24576, pw: 0 },
    deps: { GLTerrainRenderer: class {} as any, initMaterialAtlas: async () => {},
      getWorldSize: () => 70, getWorldCenter: () => 35, GENERATOR_CONFIG: {} },
    gen: { seed: 42, isNGP: false, tileLayers: [], biomeData: { pixels: new Uint32Array(70 * 48) } },
    renderer, signal: lifetime.signal, onFailure: () => {},
    clip: { draw: (context, rendered) => context.drawImage(rendered, 0, 0), hasTerrain: () => true, dispose() {} },
  });
  viewer.addHandler('tile-load-failed', (event: any) => failed.push(event));
  try {
    const item = await new Promise<any>((resolve, reject) => viewer.addTiledImage({
      tileSource: source, x: -17920, y: -7168, width: 35840,
      success: (event: any) => resolve(event.item), error: reject,
    }));
    viewer.autoResize = false;
    viewer.viewport.resize(new OSD.Point(1920, 1080), true);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    // Real uncached TileSource + queue; each asynchronous render takes one
    // virtual second. This is a timeout/liveness replay, not a GPU benchmark.
    for (const x of [-8000, 0, 8000]) {
      viewer.viewport.fitBounds(new OSD.Rect(x, 0, 7680, 4320), true);
      for (let i = 0; i < 10; i++) {
        viewer.forceRedraw(); runFrame();
        await vi.advanceTimersByTimeAsync(16);
      }
    }
    const launched = viewer.imageLoader.jobsInProgress;
    if (admission) expect(launched).toBeLessThanOrEqual(2);
    else expect(launched).toBeGreaterThan(60);
    expect(started.length).toBe(2);
    await vi.advanceTimersByTimeAsync(30100);
    const renderedAtDeadline = finished.length;
    expect(maximumActive).toBe(2);
    if (admission) {
      expect(failed).toHaveLength(0);
      // Keep processing real frames after the camera settles. Rejecting every
      // finer-but-OSD-eligible level would otherwise keep loading forever.
      for (let second = 0; second < 180; second++) {
        viewer.forceRedraw(); runFrame();
        await vi.advanceTimersByTimeAsync(1000);
        expect(viewer.imageLoader.jobsInProgress).toBeLessThanOrEqual(2);
        if (item.getFullyLoaded() && viewer.terrainAdmissionStats.active === 0
          && viewer.terrainAdmissionStats.queued === 0) break;
      }
      expect(failed).toHaveLength(0);
      expect(item.getFullyLoaded()).toBe(true);
      expect(viewer.terrainAdmissionStats.active).toBe(0);
      expect(viewer.terrainAdmissionStats.queued).toBe(0);
      expect(viewer.terrainAdmissionStats.discarded).toBeGreaterThan(0);
      expect([...viewer.drawer.context.getImageData(960, 540, 1, 1).data]).toEqual([240, 128, 32, 255]);
    } else {
      expect(failed.length).toBeGreaterThan(0);
      expect(failed.every(event => event.message.includes('timeout (30000 ms)'))).toBe(true);
      expect(failed.every(event => event.tile.exists === false)).toBe(true);
    }
    console.info('[Cold AppOSD queue replay]', { admission, launched, renderedAtDeadline, rendered: finished.length,
      timedOut: failed.length, maximumActive, frameBudget: item.maxTilesPerFrame });
  } finally {
    lifetime.abort();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    viewer.destroy(); mount.remove(); frames.clear();
    silenceExpectedErrors.mockRestore();
  }
});
afterAll(() => {
  for (const [key, descriptor] of descriptors) Object.defineProperty(HTMLCanvasElement.prototype, key, descriptor);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it('opens an indexed previous Daily at its published world coordinates on a cold visit', async () => {
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  const app = new AppOSD(mount, false);
  const descriptors = vi.spyOn(OSD.TileSource.prototype, 'getImageInfo');
  vi.spyOn(app.viewer.imageLoader, 'addJob').mockImplementation(() => true);
  const bust = '2026-12-02T10:51:12.751Z';
  const placements = ['left', 'middle', 'right'].map((world, i) => {
    const origin = 'https://previous-daily-' + world + '.acidflow.stream';
    return { pw: i - 1, x: -17920 + (i - 1) * 35840, y: -31744, width: 35840,
      dziUrl: origin + '/map.dzi', bust, publication: world + '/' + bust,
      tileIndex: { width: 35840, height: 73728, tileSize: 512, url: origin + '/index.bin', sha256: 'a'.repeat(64) } };
  });
  try {
    const added = vi.fn();
    addBakedDZIsToOSD(app, placements, added);
    await vi.waitFor(() => expect(added).toHaveBeenCalledTimes(3));
    expect(descriptors).not.toHaveBeenCalled();
    expect(app.world.getItemCount()).toBe(3);
    for (const [item, region] of added.mock.calls) {
      expect(item.getBounds(true)).toMatchObject({ x: region.x, y: region.y, width: 35840, height: 73728 });
      expect(item.source).toBeInstanceOf(OSD.DziTileSource);
      expect(item.source.tileOverlap).toBe(2);
      expect(item.source.getTileUrl(17, 35, 61)).toBe(
        region.dziUrl.replace('/map.dzi', '/map_files/17/35_61.webp?v=') + encodeURIComponent(bust));
    }
    expect(added.mock.calls[0][1].pw).toBe(0);
  } finally {
    descriptors.mockRestore();
    app.viewer.destroy(); mount.remove(); frames.clear();
  }
});

function runFrame() {
  const callbacks = [...frames.values()]; frames.clear();
  for (const callback of callbacks) callback(performance.now());
}

it('presents finished worker frames through real AppOSD across all nine regions', async () => {
  const mount = document.createElement('div'); document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer;
  const originalDraw = viewer.drawer._drawTiles;
  const firstPaint = vi.fn(), failure = vi.fn(), attached = vi.fn(), disposed = vi.fn();
  let release!: () => void;
  const presentationReady = new Promise<void>(resolve => { release = resolve; });
  const pending: Array<{ plan: any; resolve: (image: any) => void }> = [];
  const backend = { backend: 'worker', configureViewport: vi.fn(async () => {}), invalidate: vi.fn(),
    render: vi.fn(() => { throw new Error('Foreground terrain used an OSD tile'); }),
    renderViewport: vi.fn((plan: any, signal: AbortSignal) => new Promise<any>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      pending.push({ plan, resolve: image => { signal.removeEventListener('abort', abort); resolve(image); } });
    })),
  };
  vi.mocked(prepareInstantTerrain).mockResolvedValue(backend);
  const gen = { seed: 1245, isNGP: false,
    tileLayers: [{ biomeName: 'coalmine', buffer: new Uint8Array(4),
      validChunks: new Set(['34,14', '35,14']) }], parallelWorlds: [-1, 0, 1],
    biomeData: { pixels: new Uint32Array(70 * 48).fill(1) } };
  const deps = { GLTerrainRenderer: class {} as any, initMaterialAtlas: async () => {},
    getWorldSize: () => 70, getWorldCenter: () => 35, GENERATOR_CONFIG: { coalmine: { color: 1, wangFile: 'mine' } } };
  const finishedRequests = new Set<typeof pending[number]>();
  const finish = (request: typeof pending[number]) => {
    if (finishedRequests.has(request)) return;
    finishedRequests.add(request);
    const canvas: any = createCanvas(request.plan.pixelWidth, request.plan.pixelHeight), context = canvas.getContext('2d');
    context.fillStyle = '#f08020'; context.fillRect(0, 0, canvas.width, canvas.height);
    canvas.close = vi.fn(); request.resolve(canvas);
  };
  try {
    expect(await addInstantTerrain(app, gen, deps, [], () => true, attached, firstPaint, failure,
      performance.now(), presentationReady, disposed)).toBe(true);
    await vi.waitFor(() => expect(attached).toHaveBeenCalledOnce());
    expect(viewer.world.getItemCount()).toBe(1);
    const item = viewer.world.getItemAt(0), source = item.source;
    expect(source.__instantViewport).toBe(true);
    expect(source.instantStats.presentation).toBe('viewport');
    expect(source.instantStats.cooking).toMatchObject({ total: 0, state: 'not-needed' });
    expect(backend.configureViewport.mock.calls[0]).toBeDefined();
    for (let i = 0; i < 3; i++) { viewer.forceRedraw(); runFrame(); }
    // The worker can finish its overview before the artwork. The viewer
    // holds that frame until it can present the complete map.
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    finish(pending[0]);
    await Promise.resolve();
    expect(source.instantStats.viewport.frames).toBe(0);
    expect(backend.render).not.toHaveBeenCalled();
    expect(firstPaint).not.toHaveBeenCalled();
    expect(viewer.imageLoader.jobsInProgress).toBe(0);

    viewer.viewport.fitBounds(new OSD.Rect(-128, 0, 256, 256), true);
    viewer.forceRedraw(); runFrame();
    release();
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    // Releasing the old overview must not announce first paint for the
    // close-up while the worker is still drawing that destination.
    expect(firstPaint).not.toHaveBeenCalled();
    // A frame may use several cropped GPU requests when reusing pan overlap.
    // Complete those real requests, rather than equating one request to a frame.
    await vi.waitFor(() => {
      pending.forEach(finish);
      viewer.forceRedraw(); runFrame();
      expect(firstPaint).toHaveBeenCalledOnce();
    });
    expect(source.instantStats.viewport.frames).toBeGreaterThanOrEqual(1);
    expect([...viewer.drawer.context.getImageData(128, 128, 1, 1).data]).toEqual([240, 128, 32, 255]);
    expect(backend.render).not.toHaveBeenCalled();
    expect(viewer.imageLoader.jobsInProgress).toBe(0);
    expect(item.getFullyLoaded()).toBe(true);
    expect(source.instantStats.coverage.regions).toBe(0);
    expect(source.instantStats.coverage.prepared).toBe(0);
    clearInstantTerrain();
    expect(disposed).toHaveBeenCalledOnce();
    viewer.world.removeItem(item);
    expect(viewer.drawer._drawTiles).toBe(originalDraw);
    expect(failure).not.toHaveBeenCalled();
  } finally {
    clearInstantTerrain();
    viewer.destroy(); mount.remove(); frames.clear();
    vi.mocked(prepareInstantTerrain).mockReset();
  }
});

it.each(['cancel', 'destroy', 'outside'])('settles terrain readiness when there is no first frame: %s', async action => {
  const mount = document.createElement('div'); document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer;
  const attached = vi.fn(), firstPaint = vi.fn(), disposed = vi.fn(), failure = vi.fn();
  const backend = { configureViewport: vi.fn(async () => {}), invalidate: vi.fn(),
    render: vi.fn(), renderViewport: vi.fn(async (plan: any) => {
      const canvas = createCanvas(plan.pixelWidth, plan.pixelHeight);
      canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height);
      return canvas;
    }) };
  vi.mocked(prepareInstantTerrain).mockResolvedValue(backend);
  let release!: () => void;
  const artwork = new Promise<void>(resolve => { release = resolve; });
  try {
    await addInstantTerrain(app,
      { seed: 42, isNGP: false, tileLayers: [], parallelWorlds: [0], biomeData: { pixels: new Uint32Array(70 * 48) } },
      { GLTerrainRenderer: class {} as any, initMaterialAtlas: async () => {},
        getWorldSize: () => 70, getWorldCenter: () => 35, GENERATOR_CONFIG: {} },
      [], () => true, attached, firstPaint, failure, performance.now(), artwork, disposed);
    await vi.waitFor(() => expect(attached).toHaveBeenCalledOnce());
    if (action === 'outside') {
      viewer.viewport.fitBounds(new OSD.Rect(1000000, 0, 512, 512), true);
      viewer.forceRedraw(); runFrame();
      expect(firstPaint).not.toHaveBeenCalled(); // scene artwork still blocks readiness
      release();
      await vi.waitFor(() => expect(firstPaint).toHaveBeenCalledOnce());
      expect(disposed).not.toHaveBeenCalled();
      viewer.viewport.fitBounds(new OSD.Rect(-128, 0, 256, 256), true);
      await vi.waitFor(() => {
        viewer.forceRedraw(); runFrame();
        expect(viewer.world.getItemAt(0).source.instantStats.firstDrawMs).toBeGreaterThan(0);
      });
      expect(firstPaint).toHaveBeenCalledOnce();
    } else {
      if (action === 'cancel') clearInstantTerrain();
      else viewer.destroy();
      expect(disposed).toHaveBeenCalledOnce();
      release();
      await Promise.resolve(); await Promise.resolve();
      expect(firstPaint).not.toHaveBeenCalled();
      expect(backend.renderViewport).not.toHaveBeenCalled();
    }
    expect(failure).not.toHaveBeenCalled();
  } finally {
    clearInstantTerrain();
    if (action !== 'destroy') viewer.destroy();
    mount.remove(); frames.clear(); vi.mocked(prepareInstantTerrain).mockReset();
  }
});

it('does not attach cancelled terrain or report generation progress after a late viewport configuration', async () => {
  const mount = document.createElement('div'); document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer;
  const attached = vi.fn(), firstPaint = vi.fn(), failure = vi.fn(), progress = vi.fn();
  let current = true, configure!: () => void;
  const configured = new Promise<void>(resolve => { configure = resolve; });
  const backend = { configureViewport: vi.fn(() => configured), invalidate: vi.fn(), render: vi.fn(), renderViewport: vi.fn() };
  vi.mocked(prepareInstantTerrain).mockResolvedValue(backend);
  window.addEventListener('biomeGenerationProgress', progress);
  try {
    const preparation = addInstantTerrain(app,
      { seed: 7, isNGP: false, tileLayers: [], biomeData: { pixels: new Uint32Array(70 * 48) } },
      { GLTerrainRenderer: class {} as any, initMaterialAtlas: async () => {},
        getWorldSize: () => 70, getWorldCenter: () => 35, GENERATOR_CONFIG: {} },
      [], () => current, attached, firstPaint, failure);
    const rejected = expect(preparation).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(backend.configureViewport).toHaveBeenCalledOnce());
    current = false; clearInstantTerrain(); configure(); await rejected;
    viewer.forceRedraw(); runFrame();
    expect(viewer.world.getItemCount()).toBe(0);
    expect(attached).not.toHaveBeenCalled();
    expect(firstPaint).not.toHaveBeenCalled();
    expect(progress).not.toHaveBeenCalled();
    expect(backend.renderViewport).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('biomeGenerationProgress', progress);
    clearInstantTerrain(); viewer.destroy(); mount.remove(); frames.clear();
    vi.mocked(prepareInstantTerrain).mockReset();
  }
});

it('sharpens a stationary real AppOSD overview as native background cooking completes, preserving transparent holes', async () => {
  const mount = document.createElement('div'); document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer;
  const lifetime = new AbortController();
  const stored = new Map<string, StoredTerrain>();
  const retention = new RetainedTerrain({
    read: async key => stored.get(key),
    write: async entries => { for (const entry of entries) stored.set(entry.key, entry.value); },
  });
  const failure = vi.fn();
  let item: any;
  const render = vi.fn((view: any) => {
    const canvas = createCanvas(view.width, view.height), context = canvas.getContext('2d');
    context.fillStyle = view.scale === 1 ? '#f08020' : '#2060a0';
    context.fillRect(0, 0, canvas.width, canvas.height);
    if (view.scale === 1) {
      context.fillStyle = '#804020';
      for (let y = 8; y < canvas.height; y += 16) context.fillRect(0, y, canvas.width, 8);
      context.clearRect(64 - view.x, 64 - view.y, 64, 64);
    }
    return canvas;
  });
  const source = createInstantTileSource({
    region: { x: 0, y: 0, width: 1024, height: 1024, pw: 0 },
    deps: { GLTerrainRenderer: class {} as any, initMaterialAtlas: async () => {},
      getWorldSize: () => 2, getWorldCenter: () => 0, GENERATOR_CONFIG: {} },
    gen: { seed: 42, isNGP: false, tileLayers: [], biomeData: { pixels: new Uint32Array(4) } },
    renderer: { render }, signal: lifetime.signal, onFailure: failure,
    retention: retention.region('stationary-cooker', 1024, 1024),
    onRetainedTiles: tiles => { if (item) refreshRetainedTerrain(viewer, item, tiles); },
    clip: { draw: (context, rendered) => context.drawImage(rendered, 0, 0), hasTerrain: () => true, dispose() {} },
  });
  const cooker = createInstantTerrainCooker({
    signal: lifetime.signal, priority: (_source, x, y) => x + y * 2,
    viewKey: () => 'stationary', persistent: () => retention.stats.persistent,
    flush: () => retention.flush(), onFailure: failure,
  });
  viewer.addHandler('tile-invalidated', applyRetainedTerrainEvent);
  try {
    item = await new Promise<any>((resolve, reject) => viewer.addTiledImage({
      tileSource: source, width: 1024, success: (event: any) => resolve(event.item), error: reject,
    }));
    // The native leaf level is outside OSD's eligible LODs at this zoom. Only
    // the background cooker can request the native samples in this replay.
    viewer.viewport.fitBounds(new OSD.Rect(0, 0, 2048, 2048), true);
    const camera = viewer.viewport.getBounds(true).clone();
    const overview = item._getTile(0, 0, 8, OSD.now(), source.getNumTiles(8));
    item._loadTile(overview, OSD.now());
    await vi.waitFor(() => expect(overview.loaded).toBe(true));
    viewer.forceRedraw(); runFrame();
    const pixel = (x: number, y: number) => [...viewer.drawer.context.getImageData(x, y, 1, 1).data];
    expect(pixel(40, 40)).toEqual([32, 96, 160, 255]);
    expect(render.mock.calls.filter(([view]) => view.scale === 1)).toHaveLength(0);
    const invalidated = vi.fn();
    viewer.addHandler('tile-invalidated', invalidated);
    const movement = vi.fn();
    viewer.addHandler('pan', movement); viewer.addHandler('zoom', movement);
    cooker.add(source); cooker.start();
    await vi.waitFor(() => {
      runFrame(); // Run only already-scheduled AppOSD frames; do not force redraw.
      expect(failure.mock.calls).toEqual([]);
      expect(cooker.stats.state).toBe('complete');
      expect(pixel(40, 40)).toEqual([240, 128, 32, 255]);
      expect(pixel(100, 100)).toEqual([240, 128, 32, 255]);
      expect(pixel(12, 12)).toEqual([0, 0, 0, 0]);
    }, { timeout: 3000 });
    expect(invalidated).toHaveBeenCalled();
    expect(render.mock.calls.filter(([view]) => view.scale === 1)).toHaveLength(4);
    expect(cooker.stats.completed).toBe(4);
    expect(viewer.viewport.getBounds(true)).toEqual(camera);
    expect(movement).not.toHaveBeenCalled();
    // Independently check all 16,384 visible pixels: each native eight-row
    // stripe becomes one screen row. Known empty native pixels replace blue
    // coarse pixels with alpha zero, including inside a still-loaded overview.
    const pixels = viewer.drawer.context.getImageData(0, 0, 128, 128).data;
    const expected = new Uint8ClampedArray(pixels.length);
    for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
      if (x >= 8 && x < 16 && y >= 8 && y < 16) continue;
      expected.set(y % 2 ? [128, 64, 32, 255] : [240, 128, 32, 255], (y * 128 + x) * 4);
    }
    expect(Array.from(pixels)).toEqual(Array.from(expected));
    expect(overview.loaded).toBe(true);
    expect(failure).not.toHaveBeenCalled();
  } finally {
    lifetime.abort(); retention.dispose();
    viewer.destroy(); mount.remove(); frames.clear();
  }
});

it('reuses previously viewed fine pixels after navigating away through the actual AppOSD frame lifecycle', async () => {
  const mount = document.createElement('div'); document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer;
  let hold = false;
  const pending: any[] = [];
  const source = new OSD.DziTileSource({ width: 4096, height: 4096, tileSize: 256,
    tileOverlap: 1, minLevel: 0, maxLevel: 12, tilesUrl: 'native://', fileFormat: 'png' });
  source.getTileUrl = (level: number, x: number, y: number) => `app:///${level}/${x}/${y}`;
  source.downloadTileStart = (job: any) => {
    if (hold) { pending.push(job); return; }
    const bounds = source.getTileBounds(job.tile.level, job.tile.x, job.tile.y, true);
    const canvas = createCanvas(bounds.width, bounds.height), context = canvas.getContext('2d');
    context.fillStyle = job.tile.level === 12 ? '#f08020' : '#2060a0';
    context.fillRect(0, 0, canvas.width, canvas.height);
    queueMicrotask(() => job.finish(context, null, 'context2d'));
  };
  try {
    const item = await new Promise<any>((resolve, reject) => viewer.addTiledImage({
      tileSource: source, width: 4096, success: (event: any) => resolve(event.item), error: reject,
    }));
    expect(item.getTilesToDraw).not.toBe(OSD.TiledImage.prototype.getTilesToDraw);
    async function load(level: number) {
      const tile = item._getTile(0, 0, level, OSD.now(), source.getNumTiles(level));
      item._loadTile(tile, OSD.now());
      await vi.waitFor(() => expect(tile.loaded).toBe(true));
      return tile;
    }
    await load(8);
    const fine = await load(12);
    hold = true;
    viewer.viewport.fitBounds(new OSD.Rect(0, 0, 256, 256), true);
    viewer.forceRedraw(); runFrame();
    const pixel = () => [...viewer.drawer.context.getImageData(8, 8, 1, 1).data];
    expect(pixel()).toEqual([240, 128, 32, 255]);
    viewer.viewport.fitBounds(new OSD.Rect(0, 0, 1024, 1024), true);
    viewer.forceRedraw(); runFrame();
    expect(fine.loaded).toBe(true);
    expect(pixel()).toEqual([240, 128, 32, 255]);
    expect(pending.length).toBeGreaterThan(0);

    // Revisit an earlier warmed area after panning elsewhere. The actual fine
    // tile is still in OSD's cache. A preceding-frame-only helper incorrectly
    // forgot it and showed coarse blue pixels despite this completed work.
    viewer.viewport.fitBounds(new OSD.Rect(2048, 2048, 256, 256), true);
    viewer.forceRedraw(); runFrame();
    viewer.viewport.fitBounds(new OSD.Rect(0, 0, 1024, 1024), true);
    viewer.forceRedraw(); runFrame();
    expect(fine.loaded).toBe(true);
    expect(pixel()).toEqual([240, 128, 32, 255]);
  } finally {
    viewer.destroy(); mount.remove(); frames.clear();
  }
});

it.each([[1, '__instantTerrain'], [2, '__instantTerrain'], [1, '__biomeBg'], [2, '__biomeBg']] as const)('keeps completed adjacent tiles solid through fractional zoom-outs and pans at density %i (%s)', async (density, tag) => {
  OSD.pixelDensityRatio = density;
  const mount = document.createElement('div'); document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer;
  let hold = false;
  const source = new OSD.TileSource({ width: 4096, height: 4096, tileSize: 256,
    tileOverlap: 0, minLevel: 4, maxLevel: 12 });
  source[tag] = true;
  source.getTileUrl = (level: number, x: number, y: number) => `fractional:///${level}/${x}/${y}`;
  source.hasTransparency = () => true;
  source.downloadTileStart = (job: any) => {
    if (hold) return;
    const bounds = source.getTileBounds(job.tile.level, job.tile.x, job.tile.y, true);
    const canvas = createCanvas(bounds.width, bounds.height), context = canvas.getContext('2d');
    context.fillStyle = job.tile.level === 12 ? '#f08020' : '#2060a0';
    context.fillRect(0, 0, canvas.width, canvas.height);
    const scale = source.getLevelScale(job.tile.level);
    context.clearRect((64 - job.tile.x * 256 / scale) * scale,
      (64 - job.tile.y * 256 / scale) * scale, 64 * scale, 64 * scale);
    queueMicrotask(() => job.finish(context, null, 'context2d'));
  };
  source.downloadTileAbort = () => {};
  try {
    const item = await new Promise<any>((resolve, reject) => viewer.addTiledImage({
      tileSource: source, width: 4096, success: (event: any) => resolve(event.item), error: reject,
    }));
    async function load(level: number, x = 0, y = 0) {
      const tile = item._getTile(x, y, level, OSD.now(), source.getNumTiles(level));
      item._loadTile(tile, OSD.now());
      await vi.waitFor(() => expect(tile.loaded).toBe(true));
    }
    viewer.viewport.fitBounds(new OSD.Rect(0, 0, 4096, 4096), true);
    await load(8);
    for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
      viewer.viewport.fitBounds(new OSD.Rect(x * 256, y * 256, 256, 256), true);
      await load(12, x, y);
    }
    hold = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    function verifyFrame() {
      const { x, y, width } = viewer.viewport.getBounds(true);
      const size = 256 * density;
      const pixels = viewer.drawer.context.getImageData(0, 0, size, size).data;
      const wrong: string[] = [];
      for (let py = 2; py < size - 2; py++) for (let px = 2; px < size - 2; px++) {
        const wx = x + (px + .5) * width / size, wy = y + (py + .5) * width / size;
        if (wx > 60 && wx < 132 && wy > 60 && wy < 132) continue;
        const index = (py * size + px) * 4;
        if (pixels[index] !== 240 || pixels[index + 1] !== 128 || pixels[index + 2] !== 32 || pixels[index + 3] !== 255)
          if (wrong.length < 20) wrong.push(`${px},${py}: ${Array.from(pixels.slice(index, index + 4))}`);
      }
      expect(wrong, `camera ${x},${y},${width}; levels ${item._lastDrawn.map((info: any) => info.level)}`).toEqual([]);
      const holeX = Math.round((96 - x) * size / width), holeY = Math.round((96 - y) * size / width);
      expect(pixels[(holeY * size + holeX) * 4 + 3]).toBe(0);
    }
    viewer.viewport.fitBounds(new OSD.Rect(0, 0, 512, 512), true);
    viewer.forceRedraw(); runFrame(); verifyFrame();
    for (const [x, y, width] of [[0, 0, 545.2], [13.4, 25.2, 597.3], [7.1, 3.2, 551.7]]) {
      const target = new OSD.Rect(x, y, width, width);
      viewer.viewport.fitBounds(target, false);
      for (let frame = 0; frame < 5; frame++) {
        await vi.advanceTimersByTimeAsync(16);
        viewer.forceRedraw(); runFrame(); verifyFrame();
      }
      viewer.viewport.fitBounds(target, true);
      viewer.forceRedraw(); runFrame(); verifyFrame();
    }
  } finally {
    viewer.destroy(); mount.remove(); frames.clear();
    vi.useRealTimers();
    OSD.pixelDensityRatio = 1;
  }
});

it('keeps a moving pinch centered across pointer updates and a one-finger handoff', () => {
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  const app = new AppOSD(mount, false), viewer = app.viewer, v = app.viewport;
  try {
    v.resetContentSize(new OSD.Point(1024, 1024));
    v.zoomTo(4, undefined, true);
    const tracker = viewer.innerTracker, point = (x: number, y: number) => new OSD.Point(x, y);
    const anchor = v.pointFromPixel(point(80, 110), true);
    const touch = { pointerType: 'touch', eventSource: tracker };
    const pinch = (x: number, y: number, from: number, to: number) =>
      tracker.pinchHandler({ ...touch, lastCenter: point(x, y), center: point(x + 18, y + 10),
        lastDistance: from, distance: to });
    // Both fingers can move before the next animation frame.
    pinch(80, 110, 80, 120);
    pinch(98, 120, 120, 160);
    expect(v.getZoom(true)).toBeCloseTo(8);
    expect(v.pixelFromPoint(anchor, true).distanceTo(point(116, 130))).toBeLessThan(1e-8);
    pinch(116, 130, 160, 0);
    pinch(116, 130, 0, 10);
    expect(v.getZoom(true)).toBeCloseTo(8);

    // OSD 6.1.1 leaves one captured touch but zero contacts on pointerleave.
    const remaining = tracker.getActivePointersListByType('touch');
    remaining.add({ id: 1, captured: true });
    viewer.raiseEvent('canvas-exit', { ...touch, tracker });
    expect(remaining.contacts).toBe(1);
    tracker.dragHandler({ ...touch, delta: point(12, -7) });
    tracker.dragEndHandler({ ...touch, speed: 940, direction: 1 });
    expect(v.pixelFromPoint(anchor).distanceTo(point(128, 123))).toBeLessThan(1e-8);
    const click = { ...touch, quick: true, preventDefaultAction: false };
    viewer.raiseEvent('canvas-click', click);
    expect(click.preventDefaultAction).toBe(true);
    remaining.removeById(1);
    remaining.removeContact();
    for (const pointerType of ['touch', 'mouse']) {
      viewer.raiseEvent('canvas-press', { pointerType });
      const tap = { quick: true, preventDefaultAction: false };
      viewer.raiseEvent('canvas-click', tap);
      expect(tap.preventDefaultAction).toBe(false);
    }
  } finally {
    viewer.destroy();
    mount.remove();
  }
});
