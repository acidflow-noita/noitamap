// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LiquidOverlay, type LiquidOverlayDeps } from '../src/liquids/overlay';
import { LiquidMaskWorkerClient, type ViewLiquidMask } from '../src/liquids/mask-worker-client';
import type { MaskBounds } from '../src/liquids/mask-index';
import type { CameraMatrix } from '../src/portals/geometry';

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function events() {
  const handlers = new Map<string, Set<() => void>>();
  return {
    handlers,
    addHandler(name: string, callback: () => void) { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name)!.add(callback); },
    removeHandler(name: string, callback: () => void) { handlers.get(name)?.delete(callback); if (!handlers.get(name)?.size) handlers.delete(name); },
    emit(name: string) { for (const callback of [...handlers.get(name) ?? []]) callback(); },
  };
}
const sampleMask = (): ViewLiquidMask => ({ x: 100, y: 100, width: 40, height: 30, pixels: new Uint8Array(1200).fill(255) });
const image = (width = 46, height = 36, scene = 0) => ({ width, height, scene, close: vi.fn() }) as unknown as ImageBitmap & { scene: number; close: ReturnType<typeof vi.fn> };
let layers: LiquidOverlay[] = [], queue = new Map<number, FrameRequestCallback>(), nextFrame = 0;
let hidden = false;
let media: EventTarget & { matches: boolean };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  hidden = false; media = Object.assign(new EventTarget(), { matches: false });
  vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
  vi.stubGlobal('matchMedia', () => media);
  vi.stubGlobal('OpenSeadragon', { Point: class { constructor(public x: number, public y: number) {} } });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { queue.set(++nextFrame, callback); return nextFrame; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => queue.delete(id));
});
afterEach(() => {
  for (const layer of layers) layer.destroy();
  layers = []; queue.clear(); document.body.replaceChildren();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});
const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
function tick(now = performance.now() + 1000 / 60) {
  vi.advanceTimersByTime(Math.max(0, now - performance.now()));
  const callbacks = [...queue.values()]; queue.clear(); for (const callback of callbacks) callback(now);
}

function setup(options: { generated?: boolean; scale?: number; ratio?: number; ratioY?: number; mask?: ViewLiquidMask | null } = {}) {
  const canvas = document.createElement('div'), terrain = document.createElement('canvas'), particles = document.createElement('canvas');
  document.body.append(canvas); canvas.append(terrain, particles);
  let width = 800, height = 600, scene = 0, flipped = false, animating = false;
  const scale = options.scale ?? 1;
  let targetX: number | undefined;
  let matrix: CameraMatrix = { a: scale, b: 0, c: 0, d: scale, e: 0, f: 0 };
  Object.defineProperties(canvas, { clientWidth: { get: () => width }, clientHeight: { get: () => height } });
  terrain.width = Math.round(width * (options.ratio ?? 1)); terrain.height = Math.round(height * (options.ratioY ?? options.ratio ?? 1));
  const bus = events(), world = events(), item = events();
  const viewer = { canvas, ...bus, world: { ...world, getItemCount: () => 1, getItemAt: () => item },
    viewport: {
      pixelFromPoint: vi.fn((point: { x: number; y: number }, current: boolean) => ({
        x: matrix.a * point.x + matrix.c * point.y + (current ? matrix.e : targetX ?? matrix.e),
        y: matrix.b * point.x + matrix.d * point.y + matrix.f })),
      getFlip: () => flipped,
    },
    drawer: { canvas: terrain }, forceRedraw: vi.fn(), isAnimating: () => animating,
  };
  const provider = {
    navigationWindow: (view: MaskBounds) => ({ focus: view, saved: false,
      coverage: { ...view, x: view.x - 80, width: view.width + 160 } }),
    prepare: vi.fn(async (bounds: MaskBounds, _signal: AbortSignal, _progress?: (mask: ViewLiquidMask) => void,
      _purpose?: 'opening' | 'animation' | 'materials', activate?: Promise<void>): Promise<ViewLiquidMask | null> => {
      if (activate) await activate;
      const mask = options.mask === undefined ? sampleMask() : options.mask;
      const x = Math.floor(bounds.x / 256) * 256, y = Math.floor(bounds.y / 256) * 256;
      return mask ? { ...mask, complete: true, coverage: { x, y, width: Math.ceil((bounds.x + bounds.width - x) / 256) * 256,
        height: Math.ceil((bounds.y + bounds.height - y) / 256) * 256 } } : null;
    }),
    stats: vi.fn(() => ({ preparations: provider.prepare.mock.calls.length, cachedBlocks: 0, cachedBytes: 0,
      capturedMask: false, capture: null, missingBakedWorlds: [] as number[], liveReady: true, generatedPending: false,
      pendingBlocks: 0, progressUpdates: 0, lastPrepareMs: 0 })), destroy: vi.fn() };
  const renderer = { setSource: vi.fn((_source: any, _firstFrame?: { timeSeconds: number; strength: number }): boolean | null => true), render: vi.fn((_time: number, _strength: number): boolean | null => true),
    stats: vi.fn(() => ({ uploads: renderer.setSource.mock.calls.length * 2 })), dispose: vi.fn() };
  const factory = vi.fn((_canvas: HTMLCanvasElement) => renderer);
  const bitmap = vi.fn(async (_source: ImageBitmapSource, _x: number, _y: number, w: number, h: number, options?: ImageBitmapOptions): Promise<ImageBitmap> =>
    image(options?.resizeWidth ?? w, options?.resizeHeight ?? h, scene));
  const overlay = new LiquidOverlay(viewer, { capture: null, exclusions: () => [],
    generated: options.generated ? () => undefined : undefined }, {
    provider, renderer: factory as unknown as LiquidOverlayDeps['renderer'], bitmap: bitmap as unknown as typeof createImageBitmap,
  });
  layers.push(overlay);
  const layer = canvas.querySelector('.noitamap-liquid-wobble') as HTMLCanvasElement;
  return { overlay, layer, viewer, provider, renderer, factory, bitmap, terrain, particles, canvas, item,
    emit: bus.emit, setCamera(next: CameraMatrix) { matrix = next; }, setFlip(value: boolean) { flipped = value; },
    setAnimating(value: boolean) { animating = value; }, setTarget(x: number) { targetX = x; },
    resize(w: number, h: number, physicalWidth = w, physicalHeight = h) { width = w; height = h; terrain.width = physicalWidth; terrain.height = physicalHeight; },
    drawScene(version = 1) { scene = version; bus.emit('update-viewport'); },
  };
}
async function start(test: ReturnType<typeof setup>) {
  await vi.advanceTimersByTimeAsync(160); test.drawScene(); await flush();
}
function stop(test: ReturnType<typeof setup>, reason: string) {
  if (reason === 'disable') test.overlay.setEnabled(false);
  else if (reason === 'hidden') { hidden = true; document.dispatchEvent(new Event('visibilitychange')); }
  else if (reason === 'reduced-motion') { media.matches = true; media.dispatchEvent(new Event('change')); }
  else if (reason === 'reseed') { test.viewer.world.emit('remove-item'); test.viewer.world.emit('add-item'); }
  else if (reason === 'destroy') test.overlay.destroy();
  else if (reason === 'far-pan') { test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: -10000, f: 0 }); test.emit('pan'); }
  else { test.setCamera({ a: 2, b: 0, c: 0, d: 2, e: -10, f: 20 }); test.emit('zoom'); }
}

describe('liquid overlay scheduling and lifecycle', () => {
  it('starts a generated mask for the spring target, keeps it through nearby ticks and drops a reversed jump', async () => {
    const mode = await import('../src/liquids/simulation/mode');
    vi.spyOn(mode, 'supportsGeneratedMaterials', 'get').mockReturnValue(true);
    vi.spyOn(mode, 'settleMaterials', 'get').mockReturnValue(true);
    const test = setup({ generated: true }), pending = deferred<ViewLiquidMask | null>();
    test.provider.prepare.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(null);
    test.setAnimating(true);
    test.setTarget(-1800); test.emit('pan'); await flush();
    expect(test.provider.prepare).toHaveBeenCalledOnce();
    const [view, signal] = test.provider.prepare.mock.calls[0];
    expect(view.x).toBe(1798);
    test.setTarget(-1840);
    test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: -90, f: 0 }); test.emit('pan'); await flush();
    expect(signal.aborted).toBe(false);
    expect(test.provider.prepare).toHaveBeenCalledOnce();
    test.setTarget(1800); test.emit('pan'); await flush();
    expect(signal.aborted).toBe(true);
    pending.resolve(sampleMask()); await flush();
    test.emit('tile-loaded'); test.drawScene();
    await vi.advanceTimersByTimeAsync(5000);
    expect(test.provider.prepare).toHaveBeenCalledTimes(2);
    expect(test.bitmap).not.toHaveBeenCalled();
  });
  it('keeps the visible pool while preparing a remote spring and discards the preview on reversal', async () => {
    const mode = await import('../src/liquids/simulation/mode');
    vi.spyOn(mode, 'supportsGeneratedMaterials', 'get').mockReturnValue(true);
    vi.spyOn(mode, 'settleMaterials', 'get').mockReturnValue(true);
    const test = setup({ generated: true });
    await start(test); test.setAnimating(true);
    test.setTarget(-1600); test.emit('pan'); await flush();
    const [, signal, , , activate] = test.provider.prepare.mock.calls[1];
    const released = vi.fn();
    void activate!.then(released); await flush();
    expect(released).not.toHaveBeenCalled();
    test.setTarget(0); test.emit('pan'); await flush();
    expect(signal.aborted).toBe(true);
    test.setAnimating(false); test.emit('animation-finish'); test.drawScene(); await flush();
    expect(test.provider.prepare).toHaveBeenCalledTimes(2);
    expect(test.layer.hidden).toBe(false);
  });
  it('keeps a settled view when a drag ends before its animation mask is ready', async () => {
    const mode = await import('../src/liquids/simulation/mode');
    vi.spyOn(mode, 'supportsGeneratedMaterials', 'get').mockReturnValue(true);
    vi.spyOn(mode, 'settleMaterials', 'get').mockReturnValue(true);
    const test = setup({ generated: true });
    await start(test);
    // The displayed terrain covers the new camera, but not the predicted strip.
    Object.assign(test.provider, { readyFor: (area: MaskBounds) => area.x + area.width <= 900 });
    test.emit('material-preview-change');
    test.setAnimating(true);
    test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: -50, f: 0 });
    test.emit('pan'); await flush();
    const [ahead, signal, , , activate] = test.provider.prepare.mock.calls[1];
    expect(ahead.x + ahead.width).toBeGreaterThan(900);
    expect(activate).toBeDefined();
    test.setAnimating(false); test.emit('animation-finish'); await flush();
    expect(signal.aborted).toBe(true);
    expect(test.provider.prepare.mock.calls.at(-1)![0]).toMatchObject({ x: 48, width: 804 });
    test.drawScene(); await flush();
    expect(test.layer.hidden).toBe(false);
    // An immediate move can be the only event, with no later finish tick.
    test.emit('material-preview-change');
    test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: -70, f: 0 });
    test.emit('pan'); await flush();
    const [current, , , , wait] = test.provider.prepare.mock.calls.at(-1)!;
    expect(current).toMatchObject({ x: 68, width: 804 });
    expect(wait).toBeUndefined();
    test.drawScene(); await flush();
    expect(test.layer.hidden).toBe(false);
  });
  it('shows a partial pool during a multi-second mask preparation and keeps it animated', async () => {
    const test = setup(), full = deferred<ViewLiquidMask | null>();
    test.provider.prepare.mockImplementationOnce(async (_bounds, _signal, progress) => {
      progress?.({ ...sampleMask(), complete: false }); return full.promise;
    });
    test.setAnimating(true);
    await vi.advanceTimersByTimeAsync(16); test.drawScene(); await flush();
    expect(test.layer.hidden).toBe(false); expect(test.renderer.setSource).toHaveBeenCalledOnce();
    for (let i = 0; i < 60; i++) tick(performance.now() + 34);
    expect(test.renderer.render.mock.calls.length).toBeGreaterThanOrEqual(59);
    expect(test.provider.prepare).toHaveBeenCalledOnce();
    full.resolve({ ...sampleMask(), complete: true, coverage: { x: -256, y: -256, width: 1280, height: 1024 } });
    await flush(); test.drawScene(); await flush();
    expect(test.layer.hidden).toBe(false); expect(test.renderer.setSource).toHaveBeenCalledTimes(2);
  });
  it('resumes a known area on the next map draw after movement without another worker round trip', async () => {
    const test = setup(); await start(test); test.setAnimating(true);
    test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: -15, f: 10 }); test.drawScene();
    const uploads = test.renderer.setSource.mock.calls.length;
    test.setAnimating(false); test.emit('animation-finish'); test.drawScene(9); await flush();
    expect(test.provider.prepare).toHaveBeenCalledOnce();
    expect(test.renderer.setSource.mock.calls.length).toBe(uploads + 1);
    expect(test.renderer.setSource.mock.calls.at(-1)![0].color.scene).toBe(9);
    expect(test.layer.hidden).toBe(false); expect(test.overlay.stats().reusedMasks).toBeGreaterThan(0);
  });
  it('refreshes newly exposed cached liquid during a drag with bounded captures', async () => {
    const test = setup({ mask: { x: 0, y: 0, width: 1024, height: 768, pixels: new Uint8Array(1024 * 768).fill(255) } });
    await start(test); test.setAnimating(true);
    for (let i = 0; i < 20; i++) {
      test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: -i * 4, f: 0 }); test.drawScene(i);
      await vi.advanceTimersByTimeAsync(20); await flush();
    }
    expect(test.provider.prepare).toHaveBeenCalledOnce();
    expect(test.renderer.setSource.mock.calls.length).toBeGreaterThan(1);
    expect(test.renderer.setSource.mock.calls.length).toBeLessThanOrEqual(4);
    expect(test.layer.hidden).toBe(false);
  });
  it('keeps rendering through a long drag with no navigation uploads or terrain queries', async () => {
    const test = setup(); await start(test); tick(performance.now() + 34);
    const oldFrames = test.renderer.render.mock.calls.length;
    test.setAnimating(true);
    for (let i = 1; i <= 60; i++) {
      test.setCamera({ a: 1 + i / 120, b: 0, c: 0, d: 1 + i / 120, e: -i, f: i / 2 });
      test.emit('pan'); test.drawScene(); tick(performance.now() + 34);
      expect(test.layer.hidden).toBe(false);
    }
    expect(test.renderer.render.mock.calls.length - oldFrames).toBe(60);
    expect(test.provider.prepare).toHaveBeenCalledOnce(); expect(test.bitmap).toHaveBeenCalledOnce();
    expect(test.renderer.setSource).toHaveBeenCalledOnce(); expect(test.viewer.forceRedraw).toHaveBeenCalledOnce();

    const snapshot = deferred<ImageBitmap>(); test.bitmap.mockReturnValueOnce(snapshot.promise);
    test.setAnimating(false); test.emit('animation-finish'); await flush(); test.drawScene(2);
    expect(test.provider.prepare).toHaveBeenCalledOnce(); expect(test.bitmap).toHaveBeenCalledTimes(2);
    const frames = test.renderer.render.mock.calls.length;
    for (let i = 0; i < 20; i++) tick(performance.now() + 34);
    expect(test.layer.hidden).toBe(false); expect(test.renderer.render.mock.calls.length - frames).toBe(20);
    const [, , , width, height, options] = test.bitmap.mock.calls[1];
    snapshot.resolve(image(options?.resizeWidth ?? width, options?.resizeHeight ?? height, 2)); await flush();
    expect(test.layer.hidden).toBe(false); expect(test.renderer.setSource).toHaveBeenCalledTimes(2);
    expect(test.layer.style.transform).toBe('matrix(1,0,0,1,0,0)');
  });
  it('does not run the old crop offscreen and can reproject it back without rebuilding', async () => {
    const test = setup(); await start(test); test.setAnimating(true);
    test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: -10000, f: 0 }); test.drawScene();
    expect(test.layer.hidden).toBe(true); expect(queue.size).toBe(0);
    test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: -5, f: 0 }); test.drawScene();
    expect(test.layer.hidden).toBe(false); expect(queue.size).toBe(1);
    expect(test.bitmap).toHaveBeenCalledOnce(); expect(test.provider.prepare).toHaveBeenCalledOnce();
  });
  it('keeps the previous frame visible while an upload waits, without feeding new draws into its GPU fence', async () => {
    const test = setup(); await start(test);
    test.renderer.setSource.mockReturnValueOnce(null);
    test.emit('tile-loaded'); await vi.advanceTimersByTimeAsync(160); test.drawScene(2); await flush();
    expect(test.layer.hidden).toBe(false);
    const calls = test.renderer.render.mock.calls.length;
    tick(performance.now() + 16);
    expect(test.renderer.render).toHaveBeenCalledTimes(calls);
    await vi.advanceTimersByTimeAsync(18); await flush();
    expect(test.layer.hidden).toBe(false); expect(test.renderer.setSource).toHaveBeenCalledTimes(3);
    expect(test.bitmap).toHaveBeenCalledTimes(2);
  });
  it('keeps a high-DPI full-pool view animated with bounded uploads and the original display size', async () => {
    const test = setup({ scale: 4, mask: { x: 0, y: 0, width: 960, height: 540, pixels: new Uint8Array(960 * 540).fill(255) } });
    test.resize(3840, 2160, 7680, 4320); test.emit('resize');
    await start(test); tick();
    const source = test.renderer.setSource.mock.calls[0][0];
    expect([source.width, source.height]).toEqual([2048, 1152]);
    expect([source.color.width, source.color.height]).toEqual([2048, 1152]);
    expect(source.reduced).toBe(true);
    expect(source.screenToWorld[0]).toBeCloseTo(960 / 2048);
    expect(source.screenToWorld[3]).toBeCloseTo(540 / 1152);
    expect(test.layer.style.width).toBe('3840px'); expect(test.layer.style.height).toBe('2160px');
    expect(test.layer.style.imageRendering).toBe('pixelated');
    expect(test.layer.hidden).toBe(false); expect(test.overlay.stats().status).toBe('running');
    for (let i = 1; i <= 20; i++) tick(performance.now() + 34);
    expect(test.bitmap).toHaveBeenCalledOnce(); expect(test.renderer.setSource).toHaveBeenCalledOnce();
  });
  it('rechecks missing live inputs when terrain finishes, without polling or requiring another pan', async () => {
    const test = setup(); test.provider.prepare.mockResolvedValueOnce(null);
    const stats = test.provider.stats();
    test.provider.stats.mockReturnValue({ ...stats, generatedPending: true, liveReady: false });
    await start(test); expect(test.overlay.stats().status).toBe('no-visible-liquids');
    await vi.advanceTimersByTimeAsync(5000); expect(test.provider.prepare).toHaveBeenCalledOnce();
    test.emit('terrain-frame-ready');
    test.provider.stats.mockReturnValue(stats);
    await start(test); tick();
    expect(test.provider.prepare).toHaveBeenCalledTimes(2); expect(test.layer.hidden).toBe(false);
  });
  it('retains one snapshot while the GPU is busy without repeated map draws or captures', async () => {
    const test = setup(); test.renderer.setSource.mockReturnValueOnce(null);
    await start(test);
    expect(test.layer.hidden).toBe(true); expect(queue.size).toBe(0);
    expect(test.bitmap).toHaveBeenCalledOnce(); expect(test.viewer.forceRedraw).toHaveBeenCalledOnce();
    const bitmap = await test.bitmap.mock.results[0].value;
    expect(bitmap.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(34); await flush();
    expect(test.renderer.setSource).toHaveBeenCalledTimes(2); expect(bitmap.close).toHaveBeenCalledOnce();
    // setSource publishes the first frame atomically with its upload.
    expect(test.layer.hidden).toBe(false); expect(test.overlay.stats().frames).toBe(1);
    test.renderer.render.mockReturnValueOnce(null);
    tick(performance.now() + 34); expect(test.layer.hidden).toBe(false); expect(test.overlay.stats().frames).toBe(1);
    tick(performance.now() + 34); expect(test.layer.hidden).toBe(false); expect(test.overlay.stats().frames).toBe(2);
    expect(test.bitmap).toHaveBeenCalledOnce(); expect(test.viewer.forceRedraw).toHaveBeenCalledOnce();
  });
  it('refreshes opacity/background changes that redraw OSD without loading a tile', async () => {
    const test = setup(); await start(test); tick();
    test.item.emit('opacity-change');
    test.drawScene(9);
    expect(test.layer.hidden).toBe(true); expect(queue.size).toBe(0);
    await vi.advanceTimersByTimeAsync(80); test.drawScene(10); await flush();
    expect(test.provider.prepare).toHaveBeenCalledTimes(2);
    expect(test.renderer.setSource).toHaveBeenCalledTimes(2);
    expect(test.renderer.setSource.mock.calls[1][0].color.scene).toBe(10);
    await vi.advanceTimersByTimeAsync(500);
    expect(test.viewer.forceRedraw).toHaveBeenCalledTimes(2); // no self-triggered redraw loop
  });
  it('does not hide or recapture for repeated OSD redraws with unchanged pixels', async () => {
    const test = setup(); await start(test); tick();
    for (let i = 0; i < 60; i++) { test.drawScene(); tick(performance.now() + 34); }
    expect(test.layer.hidden).toBe(false); expect(test.bitmap).toHaveBeenCalledOnce();
    expect(test.viewer.forceRedraw).toHaveBeenCalledOnce(); expect(test.provider.prepare).toHaveBeenCalledOnce();
    test.overlay.destroy(); expect(test.item.handlers.size).toBe(0);
  });
  it('releases the retained snapshot immediately when navigation cancels a busy-GPU wait', async () => {
    const test = setup(); test.renderer.setSource.mockReturnValue(null);
    await start(test);
    const bitmap = await test.bitmap.mock.results[0].value;
    test.overlay.destroy(); await flush();
    expect(bitmap.close).toHaveBeenCalledOnce(); expect(queue.size).toBe(0);
    expect(test.renderer.setSource).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  });
  it.each(['overview', 'hidden', 'reduced-motion', 'off'])('does no preparation, capture, or GPU work while %s', async reason => {
    if (reason === 'hidden') hidden = true;
    if (reason === 'reduced-motion') media.matches = true;
    const test = setup({ scale: reason === 'overview' ? 0.1 : 1 });
    if (reason === 'off') test.overlay.setEnabled(false);
    await vi.advanceTimersByTimeAsync(5000); test.drawScene(); tick();
    expect(test.provider.prepare).not.toHaveBeenCalled(); expect(test.bitmap).not.toHaveBeenCalled();
    expect(test.factory).not.toHaveBeenCalled(); expect(test.viewer.forceRedraw).not.toHaveBeenCalled();
    expect(queue.size).toBe(0); expect(test.layer.hidden).toBe(true);
  });

  it('captures a finished cold terrain frame before creating or animating the GPU layer', async () => {
    const test = setup(), pending = deferred<ImageBitmap>(); test.bitmap.mockReturnValueOnce(pending.promise);
    expect(test.canvas.children[0]).toBe(test.terrain); expect(test.canvas.children[1]).toBe(test.layer.parentElement); expect(test.canvas.children[2]).toBe(test.particles);
    expect(test.layer.parentElement!.style.overflow).toBe('hidden');
    await vi.advanceTimersByTimeAsync(15); expect(test.provider.prepare).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(test.provider.prepare).toHaveBeenCalledOnce(); expect(test.viewer.forceRedraw).toHaveBeenCalledOnce();
    expect(test.bitmap).not.toHaveBeenCalled(); expect(test.factory).not.toHaveBeenCalled();
    test.drawScene(7);
    expect(test.bitmap).toHaveBeenCalledWith(test.terrain, 97, 97, 46, 36, { resizeWidth: 46, resizeHeight: 36, resizeQuality: 'pixelated' });
    expect(test.factory).not.toHaveBeenCalled(); expect(test.layer.hidden).toBe(true); expect(queue.size).toBe(0);
    const captured = image(46, 36, 7); pending.resolve(captured); await flush();
    expect(test.renderer.setSource).toHaveBeenCalledOnce(); expect(test.renderer.setSource.mock.calls[0][0].color).toBe(captured);
    expect(captured.close).toHaveBeenCalledOnce(); expect(test.renderer.render).not.toHaveBeenCalled();
    expect(test.layer.hidden).toBe(false);
    expect(test.renderer.setSource.mock.calls[0][1]).toEqual({ timeSeconds: 0, strength: 0 });
    tick(performance.now() + 34); expect(test.renderer.render).toHaveBeenCalledOnce();
    expect(test.renderer.setSource.mock.invocationCallOrder[0]).toBeLessThan(test.renderer.render.mock.invocationCallOrder[0]);
    expect(test.viewer.viewport.pixelFromPoint.mock.calls.every(([, current]) => current === true)).toBe(true);
  });

  it('starts preparing during movement and accepts useful replies without waiting for animation-finish', async () => {
    const test = setup(), pending = deferred<ViewLiquidMask | null>(); test.provider.prepare.mockReturnValueOnce(pending.promise);
    test.setAnimating(true);
    await vi.advanceTimersByTimeAsync(5); test.setCamera({ a: 1, b: 0, c: 0, d: 1, e: 5, f: 0 }); test.emit('pan');
    await vi.advanceTimersByTimeAsync(5); test.setCamera({ a: 2, b: 0, c: 0, d: 2, e: 5, f: 0 }); test.emit('zoom');
    await vi.advanceTimersByTimeAsync(5); expect(test.provider.prepare).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(test.provider.prepare).toHaveBeenCalledOnce();
    const signal = test.provider.prepare.mock.calls[0][1];
    test.setCamera({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 5 }); test.emit('pan'); expect(signal.aborted).toBe(false);
    pending.resolve({ ...sampleMask(), complete: true, coverage: { x: -256, y: -256, width: 1024, height: 1024 } });
    await flush(); test.drawScene(2); await flush();
    expect(test.factory).toHaveBeenCalledOnce(); expect(test.layer.hidden).toBe(false);
    expect(test.provider.prepare).toHaveBeenCalledOnce();
  });

  it('caps animation at thirty frames per second without recapturing, preparing, or redrawing terrain', async () => {
    const test = setup(); await start(test);
    const began = performance.now();
    for (let i = 1; i <= 120; i++) tick(began + i * 1000 / 120);
    expect(test.renderer.render.mock.calls.length).toBeGreaterThanOrEqual(29);
    expect(test.renderer.render.mock.calls.length).toBeLessThanOrEqual(31);
    expect(test.provider.prepare).toHaveBeenCalledOnce(); expect(test.bitmap).toHaveBeenCalledOnce();
    expect(test.renderer.setSource).toHaveBeenCalledOnce(); expect(test.viewer.forceRedraw).toHaveBeenCalledOnce();
    expect(test.overlay.stats()).toMatchObject({ targetFPS: 30, captures: 1, status: 'running' });
    expect(queue.size).toBe(1);
  });

  it('keeps an animated frame aligned during movement and replaces it without hiding it', async () => {
    const test = setup(); await start(test); tick();
    const previousFrames = test.renderer.render.mock.calls.length;
    test.setCamera({ a: 2, b: 0, c: 0, d: 2, e: -30, f: 10 }); test.drawScene(2);
    expect(test.layer.hidden).toBe(false); expect(queue.size).toBe(1);
    expect(test.layer.style.transform).toBe('matrix(2,0,0,2,67,107)');
    tick(performance.now() + 34); expect(test.renderer.render).toHaveBeenCalledTimes(previousFrames + 1);
    await vi.advanceTimersByTimeAsync(160); test.drawScene(3); await flush();
    expect(test.renderer.setSource).toHaveBeenCalledTimes(2);
    const second = test.renderer.setSource.mock.calls[1][0];
    expect(second.color.scene).toBe(3);
    expect(second.screenToWorld[0]).toBe(0.5); expect(second.screenToWorld[3]).toBe(0.5);
    expect(test.layer.hidden).toBe(false); expect(test.layer.style.transform).toBe('matrix(1,0,0,1,0,0)');
    expect(test.renderer.setSource.mock.calls[1][1]!.strength).toBeGreaterThan(0);
    expect(test.factory).toHaveBeenCalledOnce();
  });

  it('refreshes after the first tile update without waiting for a quiet interval or regenerating masks', async () => {
    const test = setup(); await start(test); tick();
    test.emit('tile-loaded');
    await vi.advanceTimersByTimeAsync(50); test.emit('terrain-cache-ready');
    expect(test.layer.hidden).toBe(false); expect(queue.size).toBe(1);
    await vi.advanceTimersByTimeAsync(109); expect(test.viewer.forceRedraw).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1); expect(test.viewer.forceRedraw).toHaveBeenCalledTimes(2);
    test.drawScene(9); await flush();
    expect(test.provider.prepare).toHaveBeenCalledOnce(); expect(test.renderer.setSource).toHaveBeenCalledTimes(2);
    expect(test.renderer.setSource.mock.calls[1][0].color.scene).toBe(9);
    expect(test.factory).toHaveBeenCalledOnce();
  });

  it('does not duplicate a pending capture when the same camera finishes moving', async () => {
    const test = setup(), pending = deferred<ImageBitmap>(); test.bitmap.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(160); test.drawScene(1);
    test.emit('animation-finish');
    pending.resolve(image(46, 36, 1)); await flush();
    test.drawScene(1); await flush();
    expect(test.bitmap).toHaveBeenCalledOnce();
  });

  it('publishes a completed snapshot despite arriving tiles, then coalesces one more refresh', async () => {
    const test = setup(), pending = deferred<ImageBitmap>(); test.bitmap.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(160); test.drawScene(1);
    test.emit('terrain-cache-ready');
    const stale = image(46, 36, 1); pending.resolve(stale); await flush();
    expect(stale.close).toHaveBeenCalledOnce();
    expect(test.renderer.setSource).toHaveBeenCalledOnce(); expect(test.layer.hidden).toBe(false); expect(queue.size).toBe(1);
    await vi.advanceTimersByTimeAsync(160); test.drawScene(2); await flush();
    expect(test.renderer.setSource).toHaveBeenCalledTimes(2); expect(test.renderer.setSource.mock.calls[1][0].color.scene).toBe(2);
    expect(test.provider.prepare).toHaveBeenCalledOnce();
  });

  it.each(['disable', 'hidden', 'reduced-motion', 'far-pan', 'reseed', 'destroy'])('ignores mask completion after %s', async reason => {
    const test = setup(), pending = deferred<ViewLiquidMask | null>(); test.provider.prepare.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(160); const signal = test.provider.prepare.mock.calls[0][1];
    stop(test, reason); expect(signal.aborted).toBe(true);
    pending.resolve(sampleMask()); await flush(); test.drawScene();
    expect(test.bitmap).not.toHaveBeenCalled(); expect(test.factory).not.toHaveBeenCalled();
    expect(test.viewer.forceRedraw).not.toHaveBeenCalled(); expect(queue.size).toBe(0); expect(test.layer.hidden).toBe(true);
  });

  it.each(['disable', 'hidden', 'reduced-motion', 'far-pan', 'reseed', 'destroy'])('closes and discards bitmap completion after %s', async reason => {
    const test = setup(), pending = deferred<ImageBitmap>(); test.bitmap.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(160); test.drawScene(); expect(test.bitmap).toHaveBeenCalledOnce();
    stop(test, reason);
    const late = image(); pending.resolve(late); await flush();
    expect(late.close).toHaveBeenCalledOnce(); expect(test.factory).not.toHaveBeenCalled();
    expect(test.renderer.setSource).not.toHaveBeenCalled(); expect(test.layer.hidden).toBe(true); expect(queue.size).toBe(0);
  });

  it('does not display or schedule a frame if the GPU refuses its source', async () => {
    const test = setup(); test.renderer.setSource.mockReturnValue(false);
    await start(test);
    expect(test.renderer.setSource).toHaveBeenCalledOnce(); expect(test.layer.hidden).toBe(true);
    expect(queue.size).toBe(0); expect(test.overlay.stats().captures).toBe(0);
  });

  it('reprojects a completed capture across a zoom instead of discarding it, then refines the latest view', async () => {
    const test = setup(), pending = deferred<ImageBitmap>(); test.bitmap.mockReturnValueOnce(pending.promise);
    await vi.advanceTimersByTimeAsync(160); test.drawScene(1);
    test.setCamera({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 }); test.emit('zoom');
    await vi.advanceTimersByTimeAsync(160); test.drawScene(2);
    expect(test.bitmap).toHaveBeenCalledOnce();
    const stale = image(46, 36, 1); pending.resolve(stale); await flush();
    expect(stale.close).toHaveBeenCalledOnce(); expect(test.renderer.setSource).toHaveBeenCalledOnce();
    expect(test.layer.hidden).toBe(false); expect(test.layer.style.transform).toBe('matrix(2,0,0,2,97,97)');
    test.drawScene(3); await flush();
    expect(test.bitmap).toHaveBeenCalledTimes(2); expect(test.renderer.setSource).toHaveBeenCalledTimes(2);
    expect(test.renderer.setSource.mock.calls[1][0].color.scene).toBe(3);
    expect(test.renderer.setSource.mock.calls[1][0].screenToWorld[0]).toBe(0.5);
  });

  it('settles the same overview on opening and return, without enabling refraction', async () => {
    const mode = await import('../src/liquids/simulation/mode');
    vi.spyOn(mode, 'supportsGeneratedMaterials', 'get').mockReturnValue(true);
    vi.spyOn(mode, 'settleMaterials', 'get').mockReturnValue(true);
    const test = setup({ generated: true, scale: .36, mask: null });
    test.resize(1920, 1002, 3840, 2004);
    test.emit('resize'); await flush();
    for (const scale of [1.08, .36]) {
      test.setCamera({ a: scale, b: 0, c: 0, d: scale, e: 0, f: 0 });
      test.emit('zoom'); await flush();
    }
    const calls = test.provider.prepare.mock.calls;
    expect(calls.map(c => c[3])).toEqual(['materials', 'animation', 'materials']);
    expect(calls[0][0]).toEqual(calls[2][0]);
    expect(test.bitmap).not.toHaveBeenCalled();
    expect(test.layer.hidden).toBe(true);
  });

  it('applies zoom hysteresis when an already running view drops back to overview', async () => {
    const test = setup(); await start(test);
    test.setCamera({ a: 0.6, b: 0, c: 0, d: 0.6, e: 0, f: 0 }); test.emit('zoom');
    await vi.advanceTimersByTimeAsync(160); test.drawScene(2); await flush();
    expect(test.provider.prepare).toHaveBeenCalledTimes(2);
    test.setCamera({ a: 0.49, b: 0, c: 0, d: 0.49, e: 0, f: 0 }); test.emit('zoom');
    expect(test.layer.hidden).toBe(true); expect(queue.size).toBe(0);
    await vi.advanceTimersByTimeAsync(1000); expect(test.provider.prepare).toHaveBeenCalledTimes(2);
    test.setCamera({ a: 0.6, b: 0, c: 0, d: 0.6, e: 0, f: 0 }); test.emit('zoom');
    await vi.advanceTimersByTimeAsync(1000); expect(test.provider.prepare).toHaveBeenCalledTimes(2);
    test.setCamera({ a: 0.75, b: 0, c: 0, d: 0.75, e: 0, f: 0 }); test.emit('zoom');
    await vi.advanceTimersByTimeAsync(160); expect(test.provider.prepare).toHaveBeenCalledTimes(2);
    test.drawScene(); await flush(); expect(test.layer.hidden).toBe(false);
  });

  it.each(['mask', 'bitmap', 'GPU', 'render'])('keeps the original map visible and stops scheduled work after a %s failure', async stage => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const test = setup(), error = new Error(`${stage} unavailable`);
    if (stage === 'mask') test.provider.prepare.mockRejectedValueOnce(error);
    else if (stage === 'bitmap') test.bitmap.mockRejectedValueOnce(error);
    else if (stage === 'GPU') test.factory.mockImplementationOnce(() => { throw error; });
    else test.renderer.render.mockImplementationOnce(() => { throw error; });
    await start(test); tick(performance.now() + 34);
    expect(test.layer.hidden).toBe(true); expect(queue.size).toBe(0);
    expect(test.overlay.stats()).toMatchObject({ status: 'error', error: `${stage} unavailable` });
    const calls = test.viewer.forceRedraw.mock.calls.length;
    tick(performance.now() + 1000); expect(test.viewer.forceRedraw).toHaveBeenCalledTimes(calls);
    expect(test.canvas.contains(test.terrain)).toBe(true);
  });

  it('recaptures the original map after context restoration and resumes without a time jump', async () => {
    const test = setup(); await start(test); tick(); tick(performance.now() + 34);
    const elapsed = test.renderer.render.mock.calls.at(-1)![0];
    test.layer.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
    expect(test.layer.hidden).toBe(true); expect(queue.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000); expect(test.renderer.setSource).toHaveBeenCalledOnce();
    test.layer.dispatchEvent(new Event('webglcontextrestored'));
    await vi.advanceTimersByTimeAsync(80); test.drawScene(12); await flush(); tick();
    expect(test.renderer.setSource).toHaveBeenCalledTimes(2); expect(test.factory).toHaveBeenCalledOnce();
    expect(test.renderer.render.mock.calls.at(-1)![0]).toBe(elapsed);
  });

  it('aligns physical crop ratios with the drawer flip and rotation', async () => {
    const test = setup({ ratio: 1.5, ratioY: 2 });
    test.setCamera({ a: 0, b: 2, c: -2, d: 0, e: 700, f: 20 }); test.setFlip(true); test.emit('flip');
    await start(test);
    const source = test.renderer.setSource.mock.calls[0][0], [a, b, c, d, e, f] = source.screenToWorld;
    const [, x, y, width, height] = test.bitmap.mock.calls[0];
    expect(test.layer.style.left).toBe(`${x / 1.5}px`); expect(test.layer.style.top).toBe(`${y / 2}px`);
    expect(test.layer.style.width).toBe(`${width / 1.5}px`); expect(test.layer.style.height).toBe(`${height / 2}px`);
    const px = 0.5, py = 0.5, worldX = a * px + c * py + e, worldY = b * px + d * py + f;
    // OSD's projection includes rotation, while its separate drawer flip maps x to width-x.
    expect((800 - (-2 * worldY + 700)) * 1.5).toBeCloseTo(x + px, 9);
    expect((2 * worldX + 20) * 2).toBeCloseTo(y + py, 9);
    expect(source.width).toBe(width); expect(source.height).toBe(height);
  });

  it('leaves empty views idle and releases timers, callbacks, and resources exactly once', async () => {
    const empty = setup({ mask: null }); await start(empty);
    expect(empty.factory).not.toHaveBeenCalled(); expect(empty.bitmap).not.toHaveBeenCalled();
    expect(empty.overlay.stats().status).toBe('no-visible-liquids'); empty.overlay.destroy();
    const test = setup(); await start(test); test.emit('tile-loaded');
    test.overlay.destroy(); test.overlay.destroy();
    expect(test.provider.destroy).toHaveBeenCalledOnce(); expect(test.renderer.dispose).toHaveBeenCalledOnce();
    expect(test.viewer.handlers.size).toBe(0); expect(test.viewer.world.handlers.size).toBe(0);
    expect(test.canvas.contains(test.layer)).toBe(false); expect(queue.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
    hidden = true; document.dispatchEvent(new Event('visibilitychange')); media.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(5000); expect(test.provider.prepare).toHaveBeenCalledOnce();
  });
});

function fakeWorker() {
  return { onmessage: null as ((event: MessageEvent) => void) | null, onerror: null as ((event: ErrorEvent) => void) | null,
    onmessageerror: null as (() => void) | null, postMessage: vi.fn(), terminate: vi.fn() };
}

describe('liquid mask worker request lifecycle', () => {
  const bounds = { x: 0, y: 0, width: 4, height: 4 };
  it('matches responses by request and transfers crop buffers without leaving timeout work', async () => {
    const worker = fakeWorker(), client = new LiquidMaskWorkerClient(worker as unknown as Worker), signal = new AbortController().signal;
    const paint = client.paint(bounds, [{ url: '/mask.bin' }], signal), pixels = new Uint8Array(16).fill(255);
    const request = worker.postMessage.mock.calls[0][0]; expect(request).toMatchObject({ type: 'paint', bounds });
    worker.onmessage!({ data: { id: request.id, pixels } } as MessageEvent); await expect(paint).resolves.toBe(pixels);
    const crop = client.crop(bounds, pixels, [], signal), next = worker.postMessage.mock.calls[1];
    expect(next[1]).toEqual([pixels.buffer]);
    worker.onmessage!({ data: { id: next[0].id, mask: { ...bounds, pixels } } } as MessageEvent);
    await expect(crop).resolves.toEqual({ ...bounds, pixels }); expect(vi.getTimerCount()).toBe(0); client.destroy();
  });

  it('cancels a superseded request and ignores its late response', async () => {
    const worker = fakeWorker(), client = new LiquidMaskWorkerClient(worker as unknown as Worker), controller = new AbortController();
    const result = client.paint(bounds, [], controller.signal).catch(error => error), id = worker.postMessage.mock.calls[0][0].id;
    controller.abort('superseded seed'); await expect(result).resolves.toBe('superseded seed');
    expect(worker.postMessage.mock.calls.at(-1)![0]).toEqual({ type: 'cancel', id });
    expect(vi.getTimerCount()).toBe(0);
    expect(() => worker.onmessage!({ data: { id, pixels: new Uint8Array(16) } } as MessageEvent)).not.toThrow(); client.destroy();
  });

  it.each(['dispose', 'worker-error', 'message-error'])('rejects pending and future work immediately after %s', async reason => {
    const worker = fakeWorker(), client = new LiquidMaskWorkerClient(worker as unknown as Worker), signal = new AbortController().signal;
    const pending = client.paint(bounds, [], signal).catch(error => error);
    if (reason === 'dispose') client.destroy();
    else if (reason === 'worker-error') worker.onerror!({ message: 'GPU worker failed' } as ErrorEvent);
    else worker.onmessageerror!();
    expect(await pending).toMatchObject({ name: reason === 'dispose' ? 'AbortError' : 'Error', message: expect.any(String) });
    expect(vi.getTimerCount()).toBe(0);
    let rejected = false;
    const future = client.paint(bounds, [], signal).catch(() => { rejected = true; });
    await flush();
    try {
      expect(rejected).toBe(true); expect(worker.postMessage).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
    } finally { client.destroy(); await future; }
  });

  it('cleans up timeout, synchronous post failure, and already-aborted requests', async () => {
    const worker = fakeWorker(), client = new LiquidMaskWorkerClient(worker as unknown as Worker), controller = new AbortController();
    const timed = client.paint(bounds, [], controller.signal).catch(error => error);
    await vi.advanceTimersByTimeAsync(35_000); expect((await timed).message).toMatch(/timed out/); expect(vi.getTimerCount()).toBe(0);
    worker.postMessage.mockImplementationOnce(() => { throw new Error('Detached buffer'); });
    await expect(client.paint(bounds, [], controller.signal)).rejects.toThrow('Detached buffer'); expect(vi.getTimerCount()).toBe(0);
    const calls = worker.postMessage.mock.calls.length; controller.abort();
    await expect(client.paint(bounds, [], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(worker.postMessage).toHaveBeenCalledTimes(calls); expect(vi.getTimerCount()).toBe(0); client.destroy();
  });
});
