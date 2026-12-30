import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { previewPages } from '../src/liquids/simulation/pages';
import { edgeDetailWeight, edgePatchRegion, primeEdgePatches, takeEdgePatches, type EdgePixels } from '../src/telescope/edge-patch-cache';
import { createWorldEdgeDetail } from '../src/telescope/world-edge-detail';
import type { GenerationResult } from '../src/telescope/telescope-adapter';

const reads = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn() }));
vi.mock('../src/telescope/prepared-world-cache', () => ({ readWorldParts: reads.get, saveWorldParts: reads.save }));
vi.mock('../src/telescope/cpu-terrain-client', () => ({
  sharedCpuTerrainPool: () => ({ limit: 2, context: () => ({}), ready: async () => {}, release() {} }),
}));
vi.mock('../src/telescope/mountain-terrain-border', () => ({ createMountainTerrainBorders: () => ({ dispose() {} }) }));
vi.mock('../src/telescope/mountain-terrain-ownership', () => ({
  createPixelTerrainOwnership: () => ({ width: 70, owners: new Int16Array(70 * 48).fill(-1) }),
}));
vi.mock('noita-telescope-full-pixels/edge_decals.js', () => ({ EDGE_DECAL_HALO: 4 }));
vi.mock('noita-telescope-full-pixels/generator_config.js', () => ({ GENERATOR_CONFIG: {} }));
vi.mock('../src/telescope/scene-material-edges', () => ({ paintWorldSceneEdges: vi.fn() }));

const area = { left: -190, top: 1, right: 23, bottom: 205 };
const region = { left: -256, top: 0, right: 256, bottom: 256 };
const world = 'world-with-calendar-and-unlocks', prefix = 'native-edges/v1/filters/';
const pixel: EdgePixels = { colors: new Uint32Array(new Uint8Array([12, 34, 56, 255]).buffer), positions: Uint16Array.of(257) };

beforeEach(() => {
  vi.stubGlobal('indexedDB', {});
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(w: number, h: number) { return createCanvas(w, h); }
  });
  reads.get.mockReset().mockResolvedValue(new Map());
  reads.save.mockReset();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

function fixture() {
  const owner = {}, signal = new AbortController();
  const gen = { seed: 1, worldSize: 70, worldCenter: 35, worldCacheKey: world,
    parallelWorlds: [-1, 0, 1], tileLayers: [], biomeData: { pixels: new Uint32Array(70 * 48) } } as unknown as GenerationResult;
  const load = vi.fn(async () => ({ ...gen, current: () => true, materialAt: () => 0, nearby: async () => [] }));
  const redraw = vi.fn();
  return { owner, signal, load, redraw,
    start: () => primeEdgePatches(owner, world, prefix, signal.signal, area, 512, 512),
    open: () => createWorldEdgeDetail(gen, load, async () => [], redraw, prefix, owner) };
}

it('shares a slow read started on the header and publishes all native pixels at the final camera', async () => {
  vi.useFakeTimers();
  const f = fixture();
  reads.get.mockImplementationOnce(() => new Promise(done => setTimeout(() =>
    done(new Map<string, EdgePixels | null>([['-256,0', pixel], ['0,0', null]])), 90)));
  f.start();
  expect(reads.get).toHaveBeenCalledExactlyOnceWith(world, prefix, ['-256,0', '0,0']);
  await vi.advanceTimersByTimeAsync(70);
  const detail = f.open();
  expect(detail.hasVisibleDetail(area, 1)).toBe(false);
  const preparing = detail.prepare(area, 512, 512);
  await vi.advanceTimersByTimeAsync(19);
  expect(detail.ready(area, 512, 512)).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await preparing;
  expect(detail.ready(area, 512, 512)).toBe(true);
  expect(detail.ready(area, 512, 512, true)).toBe(false);
  expect(detail.hasVisibleDetail(area, 1)).toBe(true);
  expect(detail.hasVisibleDetail({ ...area, left: 0 }, 1)).toBe(false);
  expect(detail.hasVisibleDetail({ ...area, left: 0 }, 1 / 8)).toBe(false);
  const adjacent = { left: -1800, right: -1600, top: 900, bottom: 1000 };
  expect(detail.hasVisibleDetail(adjacent, 1 / 8)).toBe(true);
  expect(detail.hasVisibleDetail(adjacent, 1 / 8 + 1e-6)).toBe(false);
  expect(detail.hasVisibleDetail({ ...adjacent, left: -4096, right: -2048 }, 1 / 8)).toBe(false);
  const canvas = createCanvas(512, 256), context = canvas.getContext('2d');
  detail.viewport(context as any, region, 1, -256, 0);
  expect(detail.ready(area, 512, 512, true)).toBe(true);
  expect([...context.getImageData(1, 1, 1, 1).data]).toEqual([12, 34, 56, 255]);
  expect([...context.getImageData(257, 1, 1, 1).data]).toEqual([0, 0, 0, 0]);
  await detail.prepare(area, 512, 512);
  expect(f.redraw).toHaveBeenCalledOnce();
  expect(f.load).not.toHaveBeenCalled();
  expect(reads.get).toHaveBeenCalledOnce();
  expect(reads.save).not.toHaveBeenCalled();
  detail.dispose();
});

it('cuts old edge stamps only where material moved, even with late or cached patches', async () => {
  const f = fixture();
  const colors = new Uint32Array(256 * 256);
  colors[257] = pixel.colors[0];
  reads.get.mockResolvedValueOnce(new Map([['-256,0', pixel], ['0,0', { colors }]]));
  const detail = f.open(), ctx = createCanvas(512, 256).getContext('2d');
  const view = { x: -256, y: 0, width: 512, height: 16 };
  const show = () => {
    ctx.clearRect(0, 0, 512, 256);
    detail.viewport(ctx as any, region, 1, -256, 0);
    return [1, 257].map(x => ctx.getImageData(x, 1, 1, 1).data[3]);
  };
  const left = previewPages(view, Uint32Array.of((1 << 22) | 513), Uint32Array.of(769, 0xffffff));
  detail.setMaterialPreview(view, left);
  await detail.prepare(area, 512, 512);
  expect(show()).toEqual([0, 255]);
  detail.setMaterialPreview(view, previewPages(view, Uint32Array.of((2 << 22) | 769)));
  expect(show()).toEqual([255, 0]);
  detail.setMaterialPreview(view, left);
  expect(show()).toEqual([0, 255]);
  detail.setMaterialPreview(view);
  expect(show()).toEqual([255, 255]);
  expect(f.load).not.toHaveBeenCalled();
  detail.dispose();
});

it('counts the actual visible edge draws on both sides of the overview cutoff', async () => {
  const f = fixture();
  reads.get.mockResolvedValueOnce(new Map([['-256,0', pixel], ['0,0', pixel]]));
  f.start();
  const detail = f.open();
  await detail.prepare(area, 512, 512);
  const context = createCanvas(512, 256).getContext('2d');
  for (const [scale, span] of [[.125, 2048], [.1251, 256]]) {
    expect(detail.hasVisibleDetail(area, scale, 1)).toBe(true);
    expect(detail.hasVisibleDetail(area, scale, 2)).toBe(false);
    const paint = vi.fn();
    detail.viewport(context as any, area, scale, -256, 0, paint);
    expect(paint.mock.calls.map(row => row.slice(1))).toEqual([[256 - span, 0, span], [256, 0, span]]);
    expect(context.getImageData(1, 1, 1, 1).data[3]).toBe(0);
  }
  detail.dispose();
});

it('draws the same stone patch through the Dark Cave zoom range and retires distant views gradually', async () => {
  const detail = fixture().open(), ctx = createCanvas(256, 256).getContext('2d');
  reads.get.mockImplementation(async (_world, _prefix, keys: string[]) =>
    new Map(keys.map(key => [key, key === '-2048,512' ? pixel : null])));
  const camera = (z: number, x: number, y: number) => {
    const w = 2 ** (z / 100), h = w * 1002 / 1920;
    return { left: x - w / 2, right: x + w / 2, top: y - h / 2, bottom: y + h / 2 };
  };
  for (const z of [1238, 1206, 1200, 1080, 1238]) {
    const view = z === 1080 ? camera(z, -1657, 723) : camera(z, -1456, 648);
    await detail.prepare(view, 3840, 2004);
    detail.beginFrame(view, 3840, 2004);
    ctx.clearRect(0, 0, 256, 256);
    detail.viewport(ctx as any, view, 3840 / (view.right - view.left), -2048, 512);
    expect([...ctx.getImageData(1, 1, 1, 1).data]).toEqual([12, 34, 56, 255]);
  }
  let prior = 1;
  for (let z = 1238; z <= 1340; z++) {
    const weight = edgeDetailWeight(camera(z, -1456, 648), 3840, 2004);
    expect(prior - weight).toBeGreaterThanOrEqual(0);
    expect(prior - weight).toBeLessThan(.03);
    prior = weight;
  }
  expect(prior).toBe(0);
  detail.dispose();
});

it('shares overlapping reads across pans and paints a ready strip while the other is pending', async () => {
  vi.useFakeTimers();
  const f = fixture(), detail = f.open();
  const left = { ...area, right: -1 }, right = { ...area, left: 0 };
  let finish!: () => void;
  reads.get.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve(new Map([['-256,0', pixel]]));
  })).mockResolvedValueOnce(new Map([['0,0', pixel]]));
  detail.setNavigation(true);
  const first = detail.prepare(left, 512, 512);
  await vi.advanceTimersByTimeAsync(0);
  const second = detail.prepare(area, 512, 512);
  await vi.advanceTimersByTimeAsync(0);
  expect(reads.get.mock.calls.map(call => call[2])).toEqual([['-256,0'], ['0,0']]);
  expect(detail.hasVisibleDetail(right, 1)).toBe(true);
  expect(detail.hasVisibleDetail(left, 1)).toBe(false);
  expect(detail.ready(area, 512, 512, true)).toBe(false);
  expect(f.redraw).toHaveBeenCalledOnce();
  finish();
  await Promise.all([first, second]);
  expect(f.load).not.toHaveBeenCalled();
  const ctx = createCanvas(512, 256).getContext('2d');
  detail.viewport(ctx as any, region, 1, -256, 0);
  expect(detail.ready(area, 512, 512, true)).toBe(true);
  for (const x of [1, 257]) expect([...ctx.getImageData(x, 1, 1, 1).data]).toEqual([12, 34, 56, 255]);
  // The right patch arrived first. Its filtered border must still draw last.
  const order: number[] = [];
  detail.viewport(ctx as any, region, .9, -256, 0, (_, x) => order.push(x));
  expect(order).toEqual([0, 256]);
  detail.dispose();
});

it('eases only an already missed patch and keeps partial art out of camera snapshots', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', (draw: () => void) => setTimeout(draw, 16));
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
  const f = fixture(), detail = f.open();
  const ctx = createCanvas(512, 256).getContext('2d');
  const paint = () => {
    ctx.clearRect(0, 0, 512, 256);
    detail.beginFrame(region, 512, 256);
    detail.viewport(ctx as any, region, 1, -256, 0);
    return ctx.getImageData(1, 1, 1, 1).data[3];
  };
  reads.get.mockResolvedValueOnce(new Map([['-256,0', pixel], ['0,0', null]]));
  detail.setNavigation(true);
  const pending = detail.prepare(region, 512, 256);
  expect(paint()).toBe(0);
  await pending;
  const initial = paint();
  expect(initial).toBeGreaterThan(0);
  await vi.advanceTimersByTimeAsync(40);
  const middle = paint();
  expect(middle).toBeGreaterThan(initial);
  expect(middle).toBeLessThan(255);
  expect(detail.ready(area, 512, 256, true)).toBe(false);
  await vi.advanceTimersByTimeAsync(60);
  expect(paint()).toBe(255);
  expect(detail.ready(area, 512, 256, true)).toBe(true);
  detail.dispose();
});

it('keeps a shared patch running when a pan starts another disk read', async () => {
  vi.useFakeTimers();
  const f = fixture(), detail = f.open();
  const load = f.load.getMockImplementation()!;
  let release!: () => void, finish!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.load.mockImplementationOnce(async () => { await gate; return load(); });
  reads.get.mockResolvedValueOnce(new Map()).mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve(new Map([['0,0', null]]));
  }));
  detail.setNavigation(true);
  const first = detail.prepare({ ...area, right: -1 }, 512, 512);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.load).toHaveBeenCalledOnce();
  const second = detail.prepare(area, 512, 512);
  await vi.advanceTimersByTimeAsync(0);
  release();
  await first;
  finish();
  await second;
  expect(f.load).toHaveBeenCalledOnce();
  expect(detail.ready(area, 512, 512)).toBe(true);
  detail.dispose();
});

it('warms a bounded margin only after first paint and promotes it synchronously without drawing it early', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('Worker', class {});
  const f = fixture(), detail = f.open();
  reads.get.mockImplementation(async (_world, _prefix, keys: string[]) => new Map(keys.map(key => [key, pixel])));
  await detail.prepare(area, 512, 512);
  await vi.advanceTimersByTimeAsync(500);
  expect(reads.get).toHaveBeenCalledOnce();
  detail.setNavigation(true);
  await detail.prepare(area, 512, 512);
  await vi.advanceTimersByTimeAsync(500);
  expect(reads.get).toHaveBeenCalledTimes(2);
  const adjacent = { ...area, left: -400, right: -260 };
  const keys: string[] = reads.get.mock.calls[1][2];
  expect(keys).toContain('-512,0');
  expect(keys.length).toBeLessThanOrEqual(32);
  expect(detail.hasVisibleDetail(adjacent, 1)).toBe(false);
  // The spring crosses this patch on the way to another target.
  detail.beginFrame(adjacent, 512, 512);
  expect(detail.hasVisibleDetail(adjacent, 1)).toBe(true);
  const ctx = createCanvas(512, 256).getContext('2d');
  detail.viewport(ctx as any, adjacent, 1, -512, 0);
  expect([...ctx.getImageData(1, 1, 1, 1).data]).toEqual([12, 34, 56, 255]);
  await detail.prepare(adjacent, 512, 512);
  const wide = { left: -5000, right: 5000, top: -5000, bottom: 5000 };
  await detail.prepare(wide, 512, 512);
  detail.beginFrame(wide, 512, 512);
  expect(detail.hasVisibleDetail(wide, .05)).toBe(false);
  const paint = vi.fn();
  detail.viewport(ctx as any, wide, .05, -512, 0, paint);
  expect(paint).not.toHaveBeenCalled();
  detail.beginFrame(adjacent, 512, 512);
  expect(detail.hasVisibleDetail(adjacent, 1)).toBe(true);
  for (const left of [-3.5, 0, 86, 255, 256.5]) {
    const view = { left, top: 0, right: left + 4352, bottom: 2048 };
    expect(edgeDetailWeight(view, 1600, 900)).toBe(0);
    expect(edgeDetailWeight(view, 2176, 1024)).toBe(.5);
    expect(edgeDetailWeight(view, 3200, 1800)).toBe(1);
    expect(edgeDetailWeight(view, 1600, 900, undefined, false)).toBe(.5);
  }
  await vi.advanceTimersByTimeAsync(500);
  expect(reads.get).toHaveBeenCalledTimes(2);
  detail.dispose();
});

it.each(['partial', 'invalid', 'unreadable', 'stalled', 'fresh'])('uses normal computation for missing detail (%s)', async reason => {
  vi.useFakeTimers();
  const f = fixture();
  if (reason === 'stalled') reads.get.mockImplementationOnce(() => new Promise(() => {}));
  if (reason === 'unreadable') reads.get.mockRejectedValueOnce(new Error('storage unavailable'));
  if (reason === 'partial') reads.get.mockResolvedValueOnce(new Map([['-256,0', null]]));
  if (reason === 'invalid') reads.get.mockResolvedValueOnce(new Map([
    ['-256,0', { colors: new Uint32Array(2) }], ['0,0', { colors: new Uint32Array(3), positions: new Uint16Array(2) }],
  ]));
  if (reason !== 'fresh') f.start();
  const detail = f.open();
  const pending = detail.prepare(area, 512, 512);
  await vi.advanceTimersByTimeAsync(reason === 'stalled' ? 32 : 0);
  await pending;
  expect(detail.ready(area, 512, 512)).toBe(true);
  expect(f.load).toHaveBeenCalledTimes(reason === 'partial' ? 1 : 2);
  expect(reads.get).toHaveBeenCalledOnce();
  const saved = reads.save.mock.calls[0][2];
  expect([...saved.keys()].sort()).toEqual(reason === 'partial' ? ['0,0'] : ['-256,0', '0,0']);
  detail.dispose();
});

it.each(['wrong world', 'changed filter', 'camera moved', 'aborted', 'missing pages'])('discards mismatched read-ahead (%s)', reason => {
  const f = fixture();
  const cancel = f.start()!;
  if (reason === 'aborted') f.signal.abort();
  if (reason === 'missing pages') cancel();
  const next = reason === 'camera moved' ? { ...region, right: 512 } : region;
  expect(takeEdgePatches(f.owner, reason === 'wrong world' ? 'new' : world,
    reason === 'changed filter' ? 'other' : prefix, next)).toBeUndefined();
  expect(takeEdgePatches(f.owner, world, prefix, region)).toBeUndefined();
});

it('keeps different viewers and request lifetimes isolated, including two identical seed requests', async () => {
  const f = fixture(), second = fixture(), fresh = new AbortController();
  f.start(); second.start();
  const current = new Map([['0,0', pixel]]);
  reads.get.mockResolvedValueOnce(current);
  primeEdgePatches(f.owner, world, prefix, fresh.signal, area, 512, 512);
  f.signal.abort();
  expect(await takeEdgePatches(f.owner, world, prefix, region)).toBe(current);
  expect(await takeEdgePatches(second.owner, world, prefix, region)).toEqual(new Map());
  expect(takeEdgePatches(f.owner, world, prefix, region)).toBeUndefined();
});

it('does no optional I/O for unavailable storage, cancelled requests, malformed cameras or wide overviews', () => {
  const f = fixture();
  expect(edgePatchRegion(area, 512, 512)).toEqual(region);
  for (const right of [NaN, Infinity, -200, 1000000])
    primeEdgePatches(f.owner, world, prefix, f.signal.signal, { ...area, right }, 512, 512);
  f.signal.abort();
  f.start();
  vi.stubGlobal('indexedDB', undefined);
  fixture().start();
  expect(reads.get).not.toHaveBeenCalled();
});
