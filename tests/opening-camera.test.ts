// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { clearOpeningCamera, primeOpeningCamera, saveOpeningCamera, showOpeningCamera } from '../src/telescope/opening-camera';

const { entries } = vi.hoisted(() => ({ entries: new Map<string, any>() }));
vi.mock('../src/telescope/map-image-cache', () => ({ MapImageCache: class {
  get(key: string) { return Promise.resolve(entries.get(key)); }
  put(key: string, blob: Blob, meta: unknown) { entries.set(key, { key, blob, meta }); }
} }));

function fixture() {
  vi.useFakeTimers();
  vi.stubGlobal('indexedDB', {});
  const revoke = vi.fn(), decode = vi.fn(async () => {});
  let count = 0;
  vi.stubGlobal('URL', class extends URL { static createObjectURL = () => 'blob:pic' + count++; static revokeObjectURL = revoke; });
  vi.stubGlobal('Image', class { constructor() {
    const img = document.createElement('img');
    Object.defineProperties(img, { naturalWidth: { value: count % 3 === 1 ? 12 : 8 }, naturalHeight: { value: 6 } });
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
