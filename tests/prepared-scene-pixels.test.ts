import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeScenePack } from '../src/telescope/scene-pack';
import { encodeScenePixelRuns } from '../src/telescope/scene-pixel-runs';
import { readMapAsset } from '../src/asset-transfer';

const fixture = vi.hoisted(() => ({ fetch: vi.fn(), packs: { pixels: { url: '/pixels.bin.gz', scenes: 2, bytes: 0 } } }));
vi.mock('../src/data-archive', () => ({ getDataZip: vi.fn() }));
vi.mock('virtual:noitamap-scene-assets', () => ({ provenance: 'revision', packs: fixture.packs }));
vi.mock('../src/telescope/immutable-assets', () => ({ immutableTelescopeAssets: {
  fetchBytes: async (...args: unknown[]) => {
    const response = await fixture.fetch(...args);
    if (!response.ok) throw Error('Download failed');
    return response.arrayBuffer();
  },
}, revisionedAssetUrl: (url: string) => url }));

const pixels = new Uint8Array(256).fill(42);
function pack() {
  const data = { one: { ...encodeScenePixelRuns(pixels, 8, 8), bits: new Uint8Array(8).fill(255), airBits: new Uint8Array(8) }, two: encodeScenePixelRuns(pixels.slice().fill(9), 8, 8) };
  const bytes = encodeScenePack({ version: 1, fullPixels: true, data, spawns: { one: [], two: [] } }, 'revision');
  fixture.packs.pixels.bytes = bytes.byteLength;
  return bytes;
}
beforeEach(() => { vi.resetModules(); fixture.fetch.mockReset(); });
afterEach(() => vi.restoreAllMocks());

describe('optional prepared scene pixels', () => {
  it('decodes a shared pixel archive once per painter and falls back on a bad transfer', async () => {
    const bytes = pack().buffer as ArrayBuffer;
    fixture.fetch.mockImplementation(async () => new Response(bytes));
    const page = await import('../src/telescope/prepared-scene-pixels');
    const source = new Promise<Blob | undefined>(receive => { page.requestScenePixelArchive(receive); });
    const detached = vi.fn();
    page.requestScenePixelArchive(detached)?.();
    vi.resetModules();
    const painter = await import('../src/telescope/prepared-scene-pixels');
    const decoded = await painter.prepareScenePixelInputs(true, source);
    expect(decoded?.one.width).toBe(8);
    expect(fixture.fetch).toHaveBeenCalledOnce();
    expect(detached).not.toHaveBeenCalled();
    vi.resetModules();
    const next = await import('../src/telescope/prepared-scene-pixels');
    const fallback = await next.prepareScenePixelInputs(true, Promise.resolve(new Blob(['bad'])));
    expect(fallback).toEqual(decoded);
    expect(fixture.fetch).toHaveBeenCalledTimes(2);
  });

  it('paints from the material pack in a worker without a window and keeps catalogue copies temporary', async () => {
    const bytes = pack();
    fixture.fetch.mockResolvedValue(new Response(bytes.buffer as ArrayBuffer));
    const { prepareScenePixelInputs } = await import('../src/telescope/prepared-scene-pixels');
    await prepareScenePixelInputs(true);
    const { bindSceneInputs, ensurePixelSceneData } = await import('../src/telescope/scene-inputs');
    const original = { width: 8, height: 8, imgElement: null };
    const readImage = vi.fn();
    const ensureScenePixels = (scene: typeof original) => { if (!scene.imgElement) readImage(); };
    bindSceneInputs({ PIXEL_SCENE_DATA: { one: original, absent: original }, ensureScenePixels }, {}, true);
    vi.stubGlobal('window', undefined);
    try {
      const first = await ensurePixelSceneData('one');
      expect(first.imgElement).toEqual(pixels);
      expect(original.imgElement).toBeNull();
      first.imgElement[0] = 0;
      expect((await ensurePixelSceneData('one')).imgElement).toEqual(pixels);
      expect(readImage).not.toHaveBeenCalled();
      await ensurePixelSceneData('absent');
      expect(readImage).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it('coalesces loading, expands only requested scenes and preserves already loaded pixels', async () => {
    const bytes = pack(); fixture.fetch.mockResolvedValue(new Response(bytes.buffer as ArrayBuffer));
    const m = await import('../src/telescope/prepared-scene-pixels');
    const [a,b] = await Promise.all([m.prepareScenePixelInputs(),m.prepareScenePixelInputs()]);
    expect(a).toBe(b); expect(fixture.fetch).toHaveBeenCalledOnce();
    const target = { width:8,height:8,imgElement:null };
    m.restorePreparedScenePixels('one',target);
    expect(target.imgElement).toEqual(pixels);
    expect(a!.two.bytes.byteLength).toBe(8);
    const loaded = new Uint8Array([1,2,3,4]);
    const existing = { width:8,height:8,imgElement:loaded };
    m.restorePreparedScenePixels('one',existing);
    expect(existing.imgElement).toBe(loaded);
  });

  it('never waits for an unfinished pack when the original decoder needs pixels', async () => {
    let finish!: (response: Response) => void;
    const bytes = pack();
    fixture.fetch.mockReturnValue(new Promise<Response>(resolve => { finish=resolve; }));
    const m = await import('../src/telescope/prepared-scene-pixels');
    const pending = m.prepareScenePixelInputs();
    const target = { width:8,height:8,imgElement:null };
    expect(m.restorePreparedScenePixels('one',target)).toBeUndefined();
    expect(target.imgElement).toBeNull();
    finish(new Response(bytes.buffer as ArrayBuffer)); await pending;
    m.restorePreparedScenePixels('one',target);
    expect(target.imgElement).toEqual(pixels);
  });

  it('leaves missing/mismatched scenes to the original decoder', async () => {
    fixture.fetch.mockResolvedValue(new Response(pack().buffer as ArrayBuffer));
    vi.spyOn(console,'warn').mockImplementation(() => {});
    const m = await import('../src/telescope/prepared-scene-pixels');
    await m.prepareScenePixelInputs();
    for (const [key,width] of [['missing',8],['one',16]] as const) {
      const target = { width,height:8,imgElement:null };
      m.restorePreparedScenePixels(key,target);
      expect(target.imgElement).toBeNull();
    }
  });

  it('shares a failed optional load instead of retrying it once per scene', async () => {
    fixture.fetch.mockRejectedValue(new Error('offline'));
    const warning=vi.spyOn(console,'warn').mockImplementation(() => {});
    const m = await import('../src/telescope/prepared-scene-pixels');
    expect(await m.prepareScenePixelInputs()).toBeNull();
    expect(await m.prepareScenePixelInputs()).toBeNull();
    const target={width:8,height:8,imgElement:null};m.restorePreparedScenePixels('one',target);
    expect(target.imgElement).toBeNull();
    expect(fixture.fetch).toHaveBeenCalledOnce();expect(warning).toHaveBeenCalledOnce();
  });
});

it('serves coverage without expanding RGBA and rejects mismatched or incomplete masks', async () => {
  fixture.fetch.mockResolvedValue(new Response(pack().buffer as ArrayBuffer));
  const m = await import('../src/telescope/prepared-scene-pixels');
  const source = { width: 8, height: 8 };
  expect(m.preparedSceneMask('one', source)).toBeUndefined();
  const data = await m.prepareScenePixelInputs();
  expect(m.preparedSceneMask('one', source)?.bits).toEqual(new Uint8Array(8).fill(255));
  expect(m.preparedSceneMask('one', { width: 16, height: 4 })).toBeUndefined();
  expect(m.preparedSceneMask('two', source)).toBeUndefined();
  Object.assign(data!.one, { airBits: new Uint8Array(7) });
  expect(m.preparedSceneMask('one', source)).toBeUndefined();
});

it('uses a flat scene only with its exact default geometry, biome, artwork and layers', async () => {
  const flat = encodeScenePixelRuns(new Uint8ClampedArray(8 * 8 * 4), 8, 8);
  const first = { ...flat, art: { flat } };
  const bytes = encodeScenePack({ version: 1, fullPixels: true, data: { 'mine/stairs': first, other: flat },
    spawns: { 'mine/stairs': [], other: [] } }, 'revision');
  fixture.packs.pixels.bytes = bytes.byteLength;
  fixture.fetch.mockResolvedValue(new Response(bytes.buffer as ArrayBuffer));
  const { preparedSceneArt, prepareScenePixelInputs } = await import('../src/telescope/prepared-scene-pixels');
  const scene = { key: 'mine/stairs', name: 'stairs', variantKey: 'biome=mine', width: 8, height: 8 };
  const settings = { layers: { background: true, mid: true, visual: true }, layerOverrides: {} };
  expect(preparedSceneArt(scene, settings)).toBeUndefined();
  await prepareScenePixelInputs();
  expect(preparedSceneArt(scene, settings)).toEqual(flat);
  for (const patch of [
    { variantKey: 'biome=overworld' }, { variantKey: 'ffff=aaa&biome=mine' }, { name: 'variant' },
    { height: 2 }, { width: 4 }, { imgElement: new Uint8Array(12) },
  ]) expect(preparedSceneArt({ ...scene, ...patch }, settings)).toBeUndefined();
  expect(preparedSceneArt(scene, { ...settings, layers: { ...settings.layers, visual: false } })).toBeUndefined();
  for (const name of ['stairs', 'mine/stairs'])
    expect(preparedSceneArt(scene, { ...settings, layerOverrides: { [name]: { mid: false } } })).toBeUndefined();
});

it('keeps original artwork bytes reusable when the liquid pass consumes a layer', async () => {
  const record = encodeScenePixelRuns(new Uint8ClampedArray(8 * 8 * 4).fill(41), 8, 8);
  const visual = { ...record, preserveAlpha: true, path: 'image.png' };
  const bytes = encodeScenePack({ version: 1, fullPixels: true, data: { scene: { ...record, art: { visual } }, other: record },
    spawns: { scene: [], other: [] } }, 'revision');
  fixture.packs.pixels.bytes = bytes.byteLength;
  fixture.fetch.mockResolvedValue(new Response(bytes.buffer as ArrayBuffer));
  const { preparedArtLayer, prepareScenePixelInputs } = await import('../src/telescope/prepared-scene-pixels');
  const { ImageData } = await import('@napi-rs/canvas');
  vi.stubGlobal('ImageData', ImageData);
  try {
    await prepareScenePixelInputs();
    const read = () => preparedArtLayer('scene', 'visual', 'image.png', true)!;
    const initial = read();
    expect(initial.width).toBe(8);
    initial.data[3] = 0;
    expect(read().data[3]).toBe(41);
    expect(preparedArtLayer('scene', 'visual', 'other.png', true)).toBeUndefined();
    expect(preparedArtLayer('scene', 'visual', 'image.png', false)).toBeUndefined();
    expect(preparedArtLayer('scene', 'background', 'image.png', true)).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});

it('precomposes only binary alpha, respecting image bounds and the original layer order', async () => {
  const { flattenOpaqueLayers } = await import('../src/telescope/scene-art-pack');
  const image = (width: number, height: number, data: number[]) => ({ width, height, data: new Uint8Array(data) });
  const bottom = image(2, 2, [1,2,3,255, 4,5,6,255, 7,8,9,255, 10,11,12,255]);
  const top = image(3, 1, [1,1,1,0, 13,14,15,255, 100,100,100,255]);
  expect(flattenOpaqueLayers(2,2,[bottom, null, top]))
    .toStrictEqual(new Uint8ClampedArray([1,2,3,255, 13,14,15,255, 7,8,9,255, 10,11,12,255]));
  for (const a of [1,127,254]) {
    bottom.data[7] = a;
    expect(flattenOpaqueLayers(2,2,[bottom,top])).toBeUndefined();
  }
});

it('gives all consumers one bounded wait when the prepared download is still in flight', async () => {
  vi.useFakeTimers();
  try {
    const { prepareScenePixelInputs, joinScenePixelInputs, preparedSceneMask } =
      await import('../src/telescope/prepared-scene-pixels');
    expect(joinScenePixelInputs()).toBeUndefined();
    let finish!: (response: Response) => void;
    fixture.fetch.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const preparing = prepareScenePixelInputs();
    const first = joinScenePixelInputs();
    expect(joinScenePixelInputs()).toBe(first);
    await vi.advanceTimersByTimeAsync(1501);
    await first;
    expect(joinScenePixelInputs()).toBe(first);
    expect(preparedSceneMask('one', { width: 8, height: 8 })).toBeUndefined();
    finish(new Response(pack().buffer as ArrayBuffer));
    await preparing;
    expect(preparedSceneMask('one', { width: 8, height: 8 })).toBeDefined();
    expect(joinScenePixelInputs()).toBeUndefined();
    expect(fixture.fetch).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

it('uses the ordinary painter for invalid or wrongly sized browser images', async () => {
  const { openPreparedArt } = await import('../src/telescope/prepared-scene-pixels');
  const wrong = { width: 8, height: 9, close: vi.fn() };
  const decode = vi.fn().mockResolvedValueOnce(wrong).mockRejectedValueOnce(new Error('bad image'));
  vi.stubGlobal('createImageBitmap', decode);
  try {
    const record = { width: 8, height: 8, bytes: new Uint8Array(8) };
    expect(await openPreparedArt(record)).toBeUndefined();
    expect(wrong.close).toHaveBeenCalledOnce();
    expect(await openPreparedArt(record)).toBeUndefined();
  } finally { vi.unstubAllGlobals(); }
});

it('never falls back to a competing archive during an active slow transfer', async () => {
  vi.useFakeTimers();
  try {
    let channel!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(controller) { channel = controller; } });
    const bytes = pack();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(stream)));
    fixture.fetch.mockImplementationOnce((_key, _version, download) =>
      readMapAsset(download, async r => new Response(await r.arrayBuffer())));
    const { prepareScenePixelInputs, joinScenePixelInputs } = await import('../src/telescope/prepared-scene-pixels');
    const loading = prepareScenePixelInputs(), fallback = vi.fn();
    const wait = joinScenePixelInputs()!.then(fallback);
    await vi.advanceTimersByTimeAsync(950);
    channel.enqueue(bytes.slice(0, 10));
    await vi.advanceTimersByTimeAsync(1100);
    expect(fallback).not.toHaveBeenCalled();
    channel.enqueue(bytes.slice(10));
    channel.close();
    await loading;
    await wait;
    expect(fallback).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); vi.useRealTimers(); }
});
