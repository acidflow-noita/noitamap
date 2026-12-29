// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { clearOpeningCamera, openingTerrain, primeOpeningCamera, recoverOpeningTerrain, saveOpeningCamera, showOpeningCamera } from '../src/telescope/opening-camera';
import { openingCameraQueue } from '../src/telescope/opening-camera-queue';

const { entries } = vi.hoisted(() => ({ entries: new Map<string, any>() }));
vi.mock('../src/telescope/map-image-cache', () => ({ MapImageCache: class {
  get(key: string) { return Promise.resolve(entries.get(key)); }
  put(key: string, blob: Blob, meta: unknown, saved: number) { entries.set(key, { key, blob, meta, saved }); }
} }));

function fixture(terrainOnly = false) {
  vi.useFakeTimers();
  vi.stubGlobal('indexedDB', {});
  const revoke = vi.fn(), decode = vi.fn(async () => {});
  let count = 0;
  vi.stubGlobal('URL', class extends URL { static createObjectURL = () => 'blob:pic' + count++; static revokeObjectURL = revoke; });
  vi.stubGlobal('Image', class { constructor() {
    const img = document.createElement('img');
    Object.defineProperties(img, { naturalWidth: { value: terrainOnly || count % 3 === 1 ? 12 : 8 }, naturalHeight: { value: 6 } });
    img.decode = decode;
    return img;
  } });
  const canvas = document.createElement('div');
  document.body.append(canvas);
  function plane(width = 8) {
    const surface = document.createElement('canvas');
    surface.width = width; surface.height = 6;
    surface.toBlob = vi.fn(fn => fn(new Blob([new Uint8Array(10)])));
    canvas.append(surface);
    return surface;
  }
  const layers = { background: plane(), terrain: plane(12), top: plane(), transform: 'matrix(1, 0, 0, 1, 0, -12)' };
  layers.terrain.style.transform = layers.transform;
  layers.terrain.style.imageRendering = 'pixelated';
  const handlers = new Map<string, Set<() => void>>();
  const source = { tilesUrl: 'https://example.test/version1/', queryParams: '?v=1' };
  const geometry = { x: 4, y: 3, zoom: 0.5, rotation: 0, flip: false };
  const osd = { canvas, drawer: { canvas: layers.top }, viewport: {
    getCenter: () => geometry, getZoom: () => geometry.zoom, getContainerSize: () => ({ x: 8, y: 6 }),
    getRotation: () => geometry.rotation, getFlip: () => geometry.flip },
    world: { getItemCount: () => 1, getItemAt: () => ({ source }) },
    staticBackgroundResidency: { cameraReady: vi.fn(() => true) },
    addHandler(name: string, handler: () => void) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name)!.add(handler);
    },
    removeHandler(name: string, handler: () => void) { handlers.get(name)?.delete(handler); },
  };
  const lifetime = new AbortController();
  const show = (key = 'run') => showOpeningCamera(osd, key, lifetime.signal);
  const save = async () => {
    saveOpeningCamera(osd, 'run', lifetime.signal, () => layers);
    await vi.advanceTimersByTimeAsync(200);
  };
  return { layers, osd, source, geometry, lifetime, revoke, decode, show, save,
    imgs: () => Array.from(canvas.querySelectorAll('img')),
    raise(name: string) { handlers.get(name)?.forEach(handler => handler()); } };
}
afterEach(() => {
  entries.clear(); document.body.replaceChildren();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it('skips repeat encodes for an intact camera and writes again after eviction', async () => {
  const f = fixture();
  await f.save();
  const move = async (x: number) => {
    f.geometry.x = x;
    f.raise('pan');
    await vi.advanceTimersByTimeAsync(200);
  };
  await move(20);
  await move(4);
  expect(f.layers.top.toBlob).toHaveBeenCalledTimes(2);
  entries.clear();
  await move(20);
  expect(f.layers.top.toBlob).toHaveBeenCalledTimes(3);
  expect(entries.size).toBe(1);
  f.lifetime.abort();
});

it('reuses the exact image just shown on reload, but replaces an evicted one', async () => {
  const original = fixture();
  await original.save();
  original.lifetime.abort();

  const reload = fixture();
  await reload.show();
  expect(reload.imgs()).toHaveLength(3);
  clearOpeningCamera(reload.osd);
  await reload.save();
  expect(reload.layers.top.toBlob).not.toHaveBeenCalled();
  reload.lifetime.abort();

  const evicted = fixture();
  await evicted.show();
  clearOpeningCamera(evicted.osd);
  entries.clear();
  await evicted.save();
  expect(evicted.layers.top.toBlob).toHaveBeenCalledOnce();
  evicted.lifetime.abort();
});

function pendingStep() {
  let finish!: () => void;
  const promise = new Promise<void>(resolve => { finish = resolve; });
  return { promise, finish };
}

it('exposes only the decoded terrain and original grid for the confirmed world and camera', async () => {
  const f = fixture();
  const plan = { x: -2, y: -12, scale: 1, width: 12, height: 6, pixelWidth: 12, pixelHeight: 6 };
  Object.assign(f.layers, { plan });
  await f.save();
  expect(openingTerrain(f.osd, 'run')).toBeUndefined();
  await f.show();
  expect(openingTerrain(f.osd, 'other')).toBeUndefined();
  const restored = openingTerrain(f.osd, 'run')!;
  expect(restored.current()).toBe(true);
  expect(restored.image).toBe(f.imgs()[1]);
  expect(restored.plan).toEqual(plan);
  for (const event of ['resize', 'pan', 'zoom', 'viewport-change']) f.raise(event);
  expect(restored.current()).toBe(true);
  f.geometry.x++;
  expect(restored.current()).toBe(false);
  f.raise('pan');
  expect(restored.current()).toBe(false);
  expect(openingTerrain(f.osd, 'run')).toBeUndefined();
  f.lifetime.abort();
});

it.each([undefined, { x: 4, y: 0, scale: 0 }, { x: 1, y: -6, scale: 2 }, { x: 3.5, y: 0, scale: 1 }])(
  'rejects absent or invalid terrain coordinates %j for the live drawer', async grid => {
    const f = fixture();
    await f.save();
    [...entries.values()][0].meta.grid = grid;
    await f.show();
    expect(openingTerrain(f.osd, 'run')).toBeUndefined();
    f.lifetime.abort();
  });

it('recovers just the terrain after a transient layout shift, once and only for the same camera', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows Firefox/163.0');
  const f = fixture(true);
  Object.assign(f.layers, { plan: { x: -2, y: -12, scale: 1, pixelWidth: 12, pixelHeight: 6 } });
  const recover = () => recoverOpeningTerrain(f.osd, 'run', f.lifetime.signal);
  await f.save();
  const pending = f.show();
  f.geometry.x++;
  f.raise('pan');
  await pending;
  f.geometry.x--;
  const plane = await recover();
  expect(plane?.current()).toBe(true);
  expect(f.decode).toHaveBeenCalledOnce();
  expect(f.imgs()).toHaveLength(0);
  expect(await recover()).toBeUndefined();
  f.geometry.x++;
  expect(plane?.current()).toBe(false);
  f.lifetime.abort();
});

it('gives a matching camera the first upload while decoding is already in progress', async () => {
  const f = fixture();
  await f.save();
  const decode = pendingStep(), queue = openingCameraQueue();
  f.decode.mockImplementationOnce(() => decode.promise);
  queue.show(f.osd, 'run', f.lifetime.signal);
  const link = vi.fn(async () => { expect(f.imgs()).toHaveLength(3); });
  const program = queue.link(link);
  await vi.advanceTimersByTimeAsync(20);
  expect(link).not.toHaveBeenCalled();
  decode.finish();
  await program;
  expect(link).toHaveBeenCalledOnce();
  f.lifetime.abort();
});

it('starts a cold link without waiting for a camera on a miss', async () => {
  const f = fixture(), queue = openingCameraQueue();
  const start = vi.fn(async () => {});
  const run = queue.link(start);
  expect(start).toHaveBeenCalledOnce();
  await run;
  const request = openingCameraQueue();
  request.show(f.osd, 'missing', f.lifetime.signal);
  await request.link(start);
  expect(start).toHaveBeenCalledTimes(2);
  expect(f.imgs()).toHaveLength(0);
  f.lifetime.abort();
});

it('lets the browser present a GPU preview before a blocking link', async () => {
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/163.0' });
  const f = fixture(), queue = openingCameraQueue();
  const camera = await import('../src/telescope/opening-camera');
  const decode = pendingStep();
  vi.spyOn(camera, 'showOpeningCamera').mockImplementationOnce(async () => { await decode.promise; return true; });
  const start = vi.fn(async () => {});
  let paint!: FrameRequestCallback;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { paint = callback; return 1; });
  queue.show(f.osd, 'run', f.lifetime.signal);
  const linked = queue.link(start);
  await vi.advanceTimersByTimeAsync(190);
  expect(start).not.toHaveBeenCalled();
  decode.finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(start).not.toHaveBeenCalled();
  paint(191);
  expect(start).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await linked;
  expect(start).toHaveBeenCalledOnce();
  f.lifetime.abort();
});

it('keeps an unrelated request independent of a failed cold link', async () => {
  const f = fixture(), queue = openingCameraQueue(), blocked = pendingStep();
  await f.save();
  [...entries.values()][0].meta.smoothing = 'auto';
  const link = queue.link(async () => { await blocked.promise; throw new Error('Lost context'); });
  queue.show(f.osd, 'run', f.lifetime.signal);
  const next = vi.fn(async () => {});
  await openingCameraQueue().link(next);
  expect(next).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.imgs()).toHaveLength(0);
  blocked.finish();
  await expect(link).rejects.toThrow('Lost context');
  await vi.advanceTimersByTimeAsync(1);
  expect(f.revoke).toHaveBeenCalledTimes(3);
  f.lifetime.abort();
});

function mockUpload() {
  vi.stubGlobal('WebGL2RenderingContext', class {});
  const noop = () => {};
  const gl = {
    FRAMEBUFFER_COMPLETE: 1, NO_ERROR: 0, drawingBufferWidth: 12, drawingBufferHeight: 6,
    createTexture: () => ({}), createFramebuffer: () => ({}),
    bindTexture: noop, pixelStorei: noop, texImage2D: vi.fn(), bindFramebuffer: noop, framebufferTexture2D: noop,
    checkFramebufferStatus: () => 1, blitFramebuffer: vi.fn(), getError: vi.fn(() => 0), isContextLost: () => false,
    deleteTexture: vi.fn(), deleteFramebuffer: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(gl as unknown as WebGL2RenderingContext);
  return gl;
}

it.each(['ready', 'lost', 'missing'])('preserves premultiplied Firefox pixels only with a %s staging canvas', async state => {
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/163.0' });
  const f = fixture();
  await f.save();
  [...entries.values()][0].meta.smoothing = 'auto';
  const gl = mockUpload();
  const copy = { drawImage: vi.fn(), isContextLost: () => state === 'lost' };
  const contexts = vi.mocked(HTMLCanvasElement.prototype.getContext);
  contexts.mockReturnValueOnce(gl as unknown as WebGL2RenderingContext);
  contexts.mockReturnValueOnce(state === 'missing' ? null : copy as unknown as CanvasRenderingContext2D);
  await f.show();
  expect(copy.drawImage).toHaveBeenCalledTimes(state === 'missing' ? 0 : 1);
  if (state === 'ready') {
    expect(gl.texImage2D.mock.calls[0].at(-1)).toBeInstanceOf(HTMLCanvasElement);
    expect(gl.blitFramebuffer).toHaveBeenCalledOnce();
    expect(f.imgs()).toHaveLength(2);
  } else {
    expect(gl.texImage2D).not.toHaveBeenCalled();
    expect(f.imgs()).toHaveLength(0);
  }
  f.lifetime.abort();
});

it.each(['unavailable', 'failed', 'undersized'])('skips a downsampled preview when the GPU is %s', async mode => {
  const f = fixture();
  await f.save();
  [...entries.values()][0].meta.smoothing = 'auto';
  const gl = mockUpload();
  if (mode === 'unavailable') vi.stubGlobal('WebGL2RenderingContext', undefined);
  else if (mode === 'undersized') gl.drawingBufferWidth = 8;
  else gl.getError.mockReturnValue(1);
  await f.show();
  expect(f.imgs()).toHaveLength(0);
  expect(f.osd.canvas.querySelector('div')).toBeNull();
  expect(f.revoke).toHaveBeenCalledTimes(3);
  if (mode === 'failed') {
    expect(gl.deleteTexture).toHaveBeenCalledOnce();
    expect(gl.deleteFramebuffer).toHaveBeenCalledOnce();
  }
  f.lifetime.abort();
});

it.each(['same', 'changed', 'cancelled'])('bounds the wait and rechecks %s cameras after a slow link', async state => {
  const f = fixture();
  await f.save();
  [...entries.values()][0].meta.smoothing = 'auto';
  const gl = mockUpload();
  const decode = pendingStep(), compile = pendingStep(), queue = openingCameraQueue();
  f.decode.mockImplementationOnce(() => decode.promise);
  const start = vi.fn(() => compile.promise);
  queue.show(f.osd, 'run', f.lifetime.signal);
  const run = queue.link(start);
  await vi.advanceTimersByTimeAsync(125);
  expect(start).toHaveBeenCalledOnce();
  decode.finish();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.imgs()).toHaveLength(0);
  if (state === 'changed') f.geometry.y++;
  if (state === 'cancelled') f.lifetime.abort();
  compile.finish();
  await run;
  await vi.advanceTimersByTimeAsync(1);
  expect(gl.blitFramebuffer).toHaveBeenCalledTimes(state === 'same' ? 1 : 0);
  expect(f.imgs()).toHaveLength(state === 'same' ? 2 : 0);
  f.lifetime.abort();
  expect(f.revoke).toHaveBeenCalledTimes(3);
});

it('does not discard matching warm decodes when the live route is confirmed', async () => {
  const f = fixture();
  await f.save();
  primeOpeningCamera(f.osd, 'run');
  await vi.advanceTimersByTimeAsync(1);
  primeOpeningCamera(f.osd, 'run');
  await f.show();
  expect(f.decode).toHaveBeenCalledTimes(3);
  expect(f.imgs()).toHaveLength(3);
  f.lifetime.abort();
});

it('keeps the camera in three original grids and restores them in the same order in one step', async () => {
  const f = fixture();
  await f.save();
  expect(entries.size).toBe(1);
  expect([...entries.values()][0].blob.size).toBe(30);
  let resume!: () => void;
  f.decode.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
  const loading = f.show();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.decode).toHaveBeenCalledTimes(3);
  expect(f.imgs()).toHaveLength(0);
  resume(); await loading;
  expect(f.imgs().map(img => img.src)).toEqual(['blob:pic0', 'blob:pic1', 'blob:pic2']);
  expect(f.imgs()[1].style.transform).toBe(f.layers.terrain.style.transform);
  expect(f.imgs().every(img => img.style.pointerEvents === 'none')).toBe(true);
  clearOpeningCamera(f.osd);
  expect(f.imgs()).toHaveLength(0);
  expect(f.revoke).toHaveBeenCalledTimes(3);
  f.lifetime.abort();
});

it('decodes a reload before the header arrives but never displays it without a matching owner', async () => {
  const f = fixture();
  await f.save();
  primeOpeningCamera(f.osd, 'run');
  await vi.advanceTimersByTimeAsync(1);
  expect(f.decode).toHaveBeenCalledTimes(3);
  expect(f.imgs()).toHaveLength(0);
  await f.show();
  expect(f.decode).toHaveBeenCalledTimes(3);
  expect(f.imgs()).toHaveLength(3);
  clearOpeningCamera(f.osd);
  primeOpeningCamera(f.osd, 'run');
  await vi.advanceTimersByTimeAsync(1);
  await f.show('other');
  expect(f.imgs()).toHaveLength(0);
  expect(f.revoke).toHaveBeenCalledTimes(6);
  f.lifetime.abort();
});

it.each(['viewport', 'expiry', 'destroy'])('discards an unused warm camera after %s', async change => {
  const f = fixture();
  await f.save();
  primeOpeningCamera(f.osd, 'run');
  await vi.advanceTimersByTimeAsync(1);
  if (change === 'viewport') { f.geometry.x++; await f.show(); }
  else if (change === 'destroy') f.raise('before-destroy');
  else await vi.advanceTimersByTimeAsync(5000);
  expect(f.imgs()).toHaveLength(0);
  expect(f.revoke).toHaveBeenCalledTimes(3);
  f.lifetime.abort();
});

it.each(['pan','zoom','flip','resize','rotate','viewport-change','map-change-start','map-source-version-change','before-destroy'])(
  'retires the entire snapshot immediately on %s', async event => {
    const f = fixture();
    await f.save(); await f.show();
    expect(f.imgs()).toHaveLength(3);
    if (event === 'pan') f.geometry.x++;
    if (event === 'zoom') f.geometry.zoom *= 2;
    if (event === 'resize') f.layers.top.width++;
    if (event === 'viewport-change') f.geometry.y++;
    f.raise(event);
    expect(f.imgs()).toHaveLength(0);
    expect(f.revoke).toHaveBeenCalledTimes(3);
    f.lifetime.abort();
  });

it('rejects other runs, shifted or zoomed cameras, changed resolution, and changed art or weather', async () => {
  const f = fixture();
  await f.save();
  await f.show('different');
  f.geometry.x++; await f.show(); f.geometry.x--;
  f.geometry.zoom *= 2; await f.show(); f.geometry.zoom /= 2;
  f.geometry.rotation++; await f.show(); f.geometry.rotation--;
  f.geometry.flip = true; await f.show(); f.geometry.flip = false;
  f.layers.top.width++; await f.show(); f.layers.top.width--;
  f.source.queryParams = '?v=2'; await f.show(); f.source.queryParams = '?v=1';
  vi.setSystemTime(Date.now() + 3600000); await f.show();
  expect(f.decode).not.toHaveBeenCalled();
  f.lifetime.abort();
});

it('retains no late images when another generation takes ownership during decode', async () => {
  const f = fixture();
  await f.save();
  f.decode.mockImplementationOnce(async () => { await Promise.resolve(); f.lifetime.abort(); });
  await f.show();
  expect(f.imgs()).toHaveLength(0);
  expect(f.revoke).toHaveBeenCalledTimes(3);
});

it('only saves the completed scene after the edge worker requests a redraw without a tile event', async () => {
  const f = fixture();
  const ready = vi.fn(() => false);
  Object.assign(f.source, { __sceneFrameReady: ready });
  await f.save();
  expect(ready).toHaveBeenCalledWith(8, 6);
  expect(f.layers.top.toBlob).not.toHaveBeenCalled();
  f.raise('update-viewport');
  await vi.advanceTimersByTimeAsync(300);
  expect(entries.size).toBe(0);
  ready.mockReturnValue(true);
  await vi.advanceTimersByTimeAsync(500);
  expect(ready).toHaveBeenCalledTimes(2);
  f.raise('update-viewport');
  await vi.advanceTimersByTimeAsync(200);
  expect(entries.size).toBe(1);
  expect(f.layers.top.toBlob).toHaveBeenCalledOnce();
  f.raise('update-viewport');
  await vi.advanceTimersByTimeAsync(200);
  expect(ready).toHaveBeenCalledTimes(3);
  f.lifetime.abort();
});

it('saves a late sky after its first visible paint and ignores a retired tab', async () => {
  const f = fixture();
  const sky = { source: { ...f.source, __seededSkyDetail: true }, opacity: 0 };
  f.osd.world.getItemAt = () => sky;
  await f.save();
  expect(entries.size).toBe(0);
  sky.opacity = 1;
  f.raise('update-viewport');
  await vi.advanceTimersByTimeAsync(200);
  expect(entries.size).toBe(1);
  f.geometry.x++;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(200);
  expect(entries.size).toBe(2);
  f.lifetime.abort();
  f.geometry.x++;
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(200);
  expect(entries.size).toBe(2);
});

it('drops the pending scene retry when the map is replaced', async () => {
  const f = fixture();
  const ready = vi.fn(() => false);
  Object.assign(f.source, { __sceneFrameReady: ready });
  await f.save();
  f.raise('map-change-start');
  ready.mockReturnValue(true);
  f.raise('update-viewport');
  await vi.advanceTimersByTimeAsync(250);
  expect(ready).toHaveBeenCalledOnce();
  expect(f.layers.top.toBlob).not.toHaveBeenCalled();
  f.lifetime.abort();
});

it.each([2560, 3840])('keeps a %i-wide camera inside the budget with no partial overlay', async width => {
  const f = fixture(true);
  vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/163.0' });
  const plan = { x: 0, y: -12, scale: 1, width: 12, height: 6, pixelWidth: 12, pixelHeight: 6 };
  Object.assign(f.layers, { plan });
  for (const layer of [f.layers.background, f.layers.top]) {
    layer.width = width; layer.height = width * 9 / 16;
  }
  await f.save();
  expect(f.layers.terrain.toBlob).toHaveBeenCalledOnce();
  expect(f.layers.top.toBlob).not.toHaveBeenCalled();
  expect(f.layers.background.toBlob).not.toHaveBeenCalled();
  [...entries.values()][0].meta.smoothing = 'auto';
  const gl = mockUpload(), queue = openingCameraQueue(), link = vi.fn(async () => {});
  vi.mocked(HTMLCanvasElement.prototype.getContext)
    .mockReturnValueOnce(gl as unknown as WebGL2RenderingContext)
    .mockReturnValueOnce({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(callback, 16));
  queue.show(f.osd, 'run', f.lifetime.signal);
  const linked = queue.link(link);
  await vi.advanceTimersByTimeAsync(360);
  expect(link).not.toHaveBeenCalled();
  expect(f.imgs()).toHaveLength(0);
  const frame = openingTerrain(f.osd, 'run')!;
  expect(frame.plan).toEqual(plan);
  expect(frame.current()).toBe(true);
  expect(frame.image.isConnected).toBe(false);
  if (width === 2560) {
    f.osd.canvas.append(frame.image);
    clearOpeningCamera(f.osd);
    await vi.advanceTimersByTimeAsync(1);
    expect(link).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(20);
  } else await vi.advanceTimersByTimeAsync(200); // Bounded even if the drawer rejects the plane.
  expect(link).toHaveBeenCalledOnce();
  await linked;
  f.lifetime.abort();
  expect(frame.current()).toBe(false);
});

it('keeps a full 1440p desktop camera and falls back to the original terrain when its PNGs exceed the storage limit', async () => {
  const f = fixture();
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('navigator', { hardwareConcurrency: 8, maxTouchPoints: 0, userAgent: 'Windows Firefox/163.0' });
  for (const layer of [f.layers.background, f.layers.top]) {
    layer.width = 2560; layer.height = 1440;
  }
  Object.assign(f.layers, { plan: { x: 0, y: 0, scale: 1, pixelWidth: 12, pixelHeight: 6 } });
  await f.save();
  expect([...entries.values()][0].meta.planes).toHaveLength(3);
  f.geometry.x++;
  f.layers.top.toBlob = fn => fn(new Blob([new Uint8Array(12 * 1024 * 1024)]));
  f.raise('animation-finish');
  await vi.advanceTimersByTimeAsync(200);
  const next = [...entries.values()][1];
  expect(next.meta.planes).toEqual([{ width: 12, height: 6, bytes: 10 }]);
  expect(next.blob.size).toBe(10);
  f.lifetime.abort();
});

it('will not save incomplete backgrounds or a viewport over budget', async () => {
  const f = fixture();
  f.osd.staticBackgroundResidency.cameraReady.mockReturnValue(false);
  await f.save();
  f.layers.terrain.width = f.layers.terrain.height = 4000;
  f.osd.staticBackgroundResidency.cameraReady.mockReturnValue(true);
  f.raise('animation-finish');
  await vi.advanceTimersByTimeAsync(200);
  expect(entries.size).toBe(0);
  expect(f.layers.top.toBlob).not.toHaveBeenCalled();
  f.lifetime.abort();
});

it('restores a stationary camera through background tile blending but never records the blend itself', async () => {
  const f = fixture();
  await f.save();
  const blend = vi.fn(() => true);
  Object.assign(f.osd, { isAnimating: blend });
  await f.show();
  expect(f.imgs()).toHaveLength(3);
  clearOpeningCamera(f.osd);
  entries.clear();
  await f.save();
  expect(entries.size).toBe(0);
});

it.each(['pan', 'rotation', 'zoom'])('rejects a moving %s even before its next displayed frame', async kind => {
  const f = fixture();
  await f.save();
  Object.assign(f.osd, { isAnimating: () => true });
  Object.assign(f.osd.viewport, {
    getCenter: (current: boolean) => ({ ...f.geometry, x: !current && kind === 'pan' ? 8 : f.geometry.x }),
    getZoom: (current: boolean) => !current && kind === 'zoom' ? 1 : f.geometry.zoom,
    getRotation: (current: boolean) => !current && kind === 'rotation' ? 45 : f.geometry.rotation,
  });
  await f.show();
  expect(f.imgs()).toHaveLength(0);
  expect(f.decode).not.toHaveBeenCalled();
});
