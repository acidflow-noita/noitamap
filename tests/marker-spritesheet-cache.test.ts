// @vitest-environment jsdom
import { Blob as FetchBlob } from 'node:buffer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import revision from '../src/data/spritesheet-revision.json';
import { url as atlasUrl, revision as atlasRevision } from 'virtual:noitamap-marker-atlas';
import { revisionedAssetUrl } from '../src/telescope/immutable-assets';

const stored = new Map<string, Response>();
const atlasSource = revisionedAssetUrl(atlasUrl, atlasRevision);
const testAtlas = { 'enemy:physics_sun_rock': { x: 0, y: 0, w: 40, h: 40 } };
let loaded: string[];
beforeEach(() => {
  vi.resetModules();
  // Node's Fetch implementation must receive its own Blob when replaying cached bytes in jsdom.
  vi.stubGlobal('Blob', FetchBlob);
  stored.clear();
  loaded = [];
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {} }));
  vi.stubGlobal('caches', { open: async () => ({
    match: async (request: Request) => stored.get(request.url)?.clone(),
    put: async (request: Request, response: Response) => { stored.set(request.url, response.clone()); },
  }) });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url === atlasSource ? Response.json(testAtlas)
    : new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } })));
  vi.stubGlobal('Image', class {
    onload?: () => void;
    set src(url: string) { loaded.push(url); queueMicrotask(() => this.onload?.()); }
  });
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL = vi.fn(() => 'blob:local-sheet');
    static revokeObjectURL = vi.fn();
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('reuses the persistent local spritesheet across reloads and coalesces callers', async () => {
  let api = await import('../src/telescope/poi-spatial-index');
  const [a, b] = await Promise.all([api.loadSpritesheetAndAtlas(), api.loadSpritesheetAndAtlas()]);
  expect(a.spritesheet).toBe(b.spritesheet);
  expect(a.atlas).toEqual(testAtlas);
  expect(a.atlas).toBe(b.atlas);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenCalledWith(`./assets/spritesheet.png?v=${revision}`, expect.anything());
  expect(fetch).toHaveBeenCalledWith(atlasSource, expect.anything());
  expect(loaded).toEqual(['blob:local-sheet']);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-sheet');
  vi.resetModules();
  api = await import('../src/telescope/poi-spatial-index');
  expect((await api.loadSpritesheetAndAtlas()).atlas).toEqual(testAtlas);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(loaded).toEqual(['blob:local-sheet', 'blob:local-sheet']);
});

it('keeps same-origin image loading available if fetch is restricted', async () => {
  vi.mocked(fetch).mockRejectedValue(new Error('connect-src denied'));
  const api = await import('../src/telescope/poi-spatial-index');
  await expect(api.loadSpritesheetAndAtlas()).resolves.toHaveProperty('spritesheet');
  expect(loaded).toEqual([`./assets/spritesheet.png?v=${revision}`]);
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});

it('decodes the stored PNG once and never transfers the live marker bitmap to a worker', async () => {
  const { loadSpritesheetAndAtlas } = await import('../src/telescope/poi-spatial-index');
  const { copyMarkerSheet, markerSheetSource, decodeMarkerSheet } = await import('../src/telescope/marker-sheet');
  const { spritesheet } = await loadSpritesheetAndAtlas();
  const live = { close: vi.fn() };
  const bitmap = vi.fn(async (input: unknown) => input instanceof FetchBlob ? live : { close: vi.fn() });
  vi.stubGlobal('createImageBitmap', bitmap);
  expect(markerSheetSource(spritesheet)).toBe(spritesheet);
  const [hint, first, second] = await Promise.all([decodeMarkerSheet(spritesheet), copyMarkerSheet(spritesheet), copyMarkerSheet(spritesheet)]);
  expect(hint).toBe(live);
  expect(bitmap.mock.calls).toEqual([[expect.any(FetchBlob)], [live], [live]]);
  expect(bitmap.mock.calls[0][0]).toBe(vi.mocked(URL.createObjectURL).mock.calls[0][0]);
  expect(first).not.toBe(second);
  first.close(); second.close();
  expect(markerSheetSource(spritesheet)).toBe(live);
  expect(live.close).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('uses the loaded image when Blob decode or the object URL is unavailable', async () => {
  const { loadSpritesheetAndAtlas } = await import('../src/telescope/poi-spatial-index');
  const { copyMarkerSheet, markerSheetSource } = await import('../src/telescope/marker-sheet');
  const { spritesheet } = await loadSpritesheetAndAtlas();
  const fallback = { close: vi.fn() };
  const bitmap = vi.fn(async (input: unknown) => {
    if (input instanceof FetchBlob) throw Error('Unsupported Blob');
    return fallback;
  });
  vi.stubGlobal('createImageBitmap', bitmap);
  await expect(copyMarkerSheet(spritesheet)).resolves.toBe(fallback);
  expect(bitmap).toHaveBeenLastCalledWith(spritesheet);
  expect(markerSheetSource(spritesheet)).toBe(spritesheet);
  const other = new Image();
  await expect(copyMarkerSheet(other)).resolves.toBe(fallback);
  expect(bitmap).toHaveBeenLastCalledWith(other);
  expect(bitmap).toHaveBeenCalledTimes(3);
});

it('discards the local PNG if the image had to fall back to its same-origin URL', async () => {
  vi.stubGlobal('Image', class {
    onload?: () => void;
    onerror?: () => void;
    set src(url: string) {
      loaded.push(url);
      queueMicrotask(() => url.startsWith('blob:') ? this.onerror?.() : this.onload?.());
    }
  });
  const { loadSpritesheetAndAtlas } = await import('../src/telescope/poi-spatial-index');
  const { copyMarkerSheet } = await import('../src/telescope/marker-sheet');
  const { spritesheet } = await loadSpritesheetAndAtlas();
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: vi.fn() })));
  await copyMarkerSheet(spritesheet);
  expect(loaded).toEqual(['blob:local-sheet', `./assets/spritesheet.png?v=${revision}`]);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:local-sheet');
  expect(createImageBitmap).toHaveBeenCalledExactlyOnceWith(spritesheet);
});

it('builds baked hit targets from metadata, then draws the first cards with one shared sheet', async () => {
  const { buildMarkerIndex, drawSpriteToCanvas, getSpritesheet } = await import('../src/telescope/poi-spatial-index');
  const result = await buildMarkerIndex({
    seed: 1902800371, worldCenter: 35, worldSize: 70, parallelWorlds: [0], pixelScenesByPW: { '0,0': [] },
    poisByPW: { '0,0': [{ type: 'entity', entity: 'physics_sun_rock', x: 17, y: 5, id: 'rock' }] },
  } as any);
  expect(result.items.some(item => item.poi.id === 'rock')).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(getSpritesheet()).toBeNull();
  expect(drawSpriteToCanvas('missing', 40, 40)).toBeNull();
  const draw = vi.fn();
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D);
  try {
    const a = drawSpriteToCanvas('enemy:physics_sun_rock', 40, 40);
    const b = drawSpriteToCanvas('enemy:physics_sun_rock', 40, 40);
    expect(a).toMatchObject({ width: 40, height: 40 });
    expect(b).not.toBe(a);
    await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(2));
    expect(draw).toHaveBeenCalledWith(getSpritesheet(), 0, 0, 40, 40, 0, 0, 40, 40);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(loaded).toEqual(['blob:local-sheet']);
  } finally { context.mockRestore(); }
});
