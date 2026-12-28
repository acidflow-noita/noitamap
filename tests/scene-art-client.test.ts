import { afterEach, expect, it, vi } from 'vitest';
import { releaseSceneArtists, sceneArtists, SceneArtPool } from '../src/telescope/scene-art-client';
import { useParallelPipeline } from '../src/telescope/parallel-pipeline';
import type { ArtRequest } from '../src/telescope/scene-art-client';

const settings = { layers: { background: true, visual: true, mid: true }, layerOverrides: {} };
const room = { name: 'shop', key: 'vault/shop', width: 8, height: 9, variantKey: 'biome=vault',
  x: -303, y: 171, imgElement: new Uint8Array(8 * 9 * 4) };
function setup(count = 2, queueSmallScenes = false) {
  const slots = Array.from({ length: count }, () => {
    const sent: ArtRequest[] = [];
    const slot = {
      sent, terminate: vi.fn(), onmessage: vi.fn(),
      postMessage(message: ArtRequest) { sent.push(message); },
      reply(i: number) {
        const bitmap = { close: vi.fn() };
        slot.onmessage({ data: { id: sent[i].id, result: { bitmap } } });
        return bitmap;
      },
    };
    return slot;
  });
  let i = 0;
  const pool = new SceneArtPool(count, () => slots[i++] as unknown as Worker, queueSmallScenes);
  return { pool, slots };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it.each([
  [4, 8, 0, false, true, 1], [5, 16, 0, false, true, 1],
  [6, 8, 0, false, true, 2], [8, undefined, 0, false, true, 2],
  [16, 8, 0, false, true, 3], [4, undefined, 0, false, false, 0],
  [4, 4, 0, false, false, 0], [3, 16, 0, false, false, 0],
  [4, 8, 2, false, false, 0], [4, 8, 0, true, false, 0],
] as const)('sizes the desktop painters for %i cores, %s GB, %i touch points and coarse pointer %s',
  (hardwareConcurrency, deviceMemory, maxTouchPoints, coarse, compiled, expected) => {
    const created = vi.fn();
    vi.stubGlobal('navigator', { hardwareConcurrency, deviceMemory, maxTouchPoints });
    vi.stubGlobal('window', { matchMedia: () => ({ matches: coarse }) });
    vi.stubGlobal('document', { defaultView: window });
    vi.stubGlobal('createImageBitmap', vi.fn());
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('Worker', class { constructor() { created(); } terminate() {} });
    try {
      expect(useParallelPipeline()).toBe(compiled);
      expect(Boolean(sceneArtists())).toBe(expected > 0);
      expect(created).toHaveBeenCalledTimes(expected);
    } finally { releaseSceneArtists(); vi.unstubAllGlobals(); }
  });

it.each([
  [true, false, 32, 32, true],
  [true, false, 8, undefined, true],
  [true, true, 32, 32, false],
  [false, false, 32, 32, false],
  [true, false, 4, 16, false],
  [true, false, 8, 4, false],
] as const)('distinguishes Windows virtual touch from a touchscreen (mouse %s, coarse %s, cores %d, memory %s)',
  (mouse, coarse, hardwareConcurrency, deviceMemory, parallel) => {
    vi.stubGlobal('navigator', { hardwareConcurrency, deviceMemory, maxTouchPoints: 2 });
    vi.stubGlobal('window', { matchMedia: (query: string) => ({
      matches: query === '(any-pointer: coarse)' ? coarse : query === '(pointer: fine) and (hover: hover)' && mouse,
    }) });
    vi.stubGlobal('document', { defaultView: window });
    vi.stubGlobal('createImageBitmap', vi.fn());
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('Worker', class { terminate() {} });
    try {
      expect(useParallelPipeline()).toBe(parallel);
      expect(Boolean(sceneArtists())).toBe(parallel);
    } finally { releaseSceneArtists(); vi.unstubAllGlobals(); }
  });

it.each([
  [0, 32, undefined, true, false, true], [0, 8, 8, true, false, true],
  [0, 8, 4, true, false, false], [0, 4, 16, true, false, false],
  [1, 32, 32, true, false, false], [undefined, 32, 32, true, false, false],
  [0, 32, 32, false, false, false], [0, 32, 32, true, true, false],
] as const)('checks a secondary coarse device with %s touch points, %i cores, %s GB, mouse %s and primary coarse %s',
  (maxTouchPoints, hardwareConcurrency, deviceMemory, mouse, primaryCoarse, expected) => {
    vi.stubGlobal('navigator', { hardwareConcurrency, deviceMemory, maxTouchPoints });
    vi.stubGlobal('window', { matchMedia: (q: string) => ({
      matches: q === '(any-pointer: coarse)' || (q === '(pointer: coarse)' && primaryCoarse) ||
        (q === '(pointer: fine) and (hover: hover)' && mouse),
    }) });
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('Worker', class {});
    try { expect(useParallelPipeline()).toBe(expected); }
    finally { vi.unstubAllGlobals(); }
  });

it('keeps a visible room in memory only and discards its late bitmap after replacement', async () => {
  const { pool, slots: [slot] } = setup(1, true);
  let active = true;
  const roomGrid = { left: -2, top: 4, center: 17920, cols: 1, mat: Uint16Array.of(5) };
  const result = pool.paint({ ...room, roomGrid }, 3332, settings, () => active, undefined, undefined, true);
  expect(slot.sent[0]).toMatchObject({ seed: 3332, stream: false, imageOnly: true, scene: { roomGrid } });
  active = false;
  const late = slot.reply(0);
  expect(await result).toBeUndefined();
  expect(late.close).toHaveBeenCalledOnce();
  pool.dispose();
});

it('warms the three independent painters without claiming a placement job', async () => {
  const { pool, slots } = setup(3, true);
  pool.primeEntrance();
  pool.primeEntrance('rooms');
  for (const slot of slots) expect(slot.sent).toEqual([{ prepare: 'all' }, { prepare: 'rooms' }]);
  const jobs = slots.map(() => pool.paint(room, 7, settings, () => true));
  for (const slot of slots) slot.reply(2);
  expect((await Promise.all(jobs)).every(art => art?.bitmap)).toBe(true);
  pool.dispose();
});

it('queues small streamed paintings without admitting an unbounded burst of decoded images', async () => {
  const { pool, slots: [slot] } = setup(1, true);
  const paint = (size: number) => pool.paint({ ...room, width: size, height: size }, 7, settings,
    () => true, undefined, async () => {});
  const jobs = Array.from({ length: 14 }, () => paint(16));
  expect(slot.sent).toHaveLength(12);
  jobs.push(paint(1024));
  slot.reply(0); slot.reply(1); slot.reply(2);
  expect(slot.sent).toHaveLength(14);
  pool.dispose();
  await Promise.all(jobs);
});

it('bounds outstanding art and routes out-of-order replies by job without cloning source pixels', async () => {
  const { pool, slots: [a, b] } = setup();
  const pending = Array.from({ length: 9 }, (_, i) => pool.paint(room, i, settings, () => true));
  expect([a.sent.length, b.sent.length]).toEqual([4, 4]);
  expect(a.sent[0].scene).toEqual({ name: room.name, key: room.key, width: 8, height: 9, x: -303, y: 171, variantKey: 'biome=vault' });
  const b3 = b.reply(3);
  expect(b.sent[4].seed).toBe(8);
  expect((await pending[7])?.bitmap).toBe(b3);
  const a2 = a.reply(2);
  expect((await pending[4])?.bitmap).toBe(a2);
  pool.dispose();
  expect((await Promise.all(pending)).filter(Boolean)).toHaveLength(2);
  expect(a.terminate).toHaveBeenCalledOnce();
  expect(b.terminate).toHaveBeenCalledOnce();
});

it('drops superseded requests and closes late replies even if the seed is identical', async () => {
  const { pool, slots: [a] } = setup(1);
  let current = true;
  const requests = Array.from({ length: 5 }, () => pool.paint(room, 123, settings, () => current));
  current = false;
  const stale = a.reply(0);
  expect(stale.close).toHaveBeenCalledOnce();
  expect(await requests[4]).toBeUndefined();
  const next = pool.paint(room, 123, settings, () => true);
  const active = a.reply(4);
  expect((await next)?.bitmap).toBe(active);
  pool.dispose();
  expect(a.reply(2).close).toHaveBeenCalledOnce();
  expect(await Promise.all(requests)).toEqual(Array(5).fill(undefined));
});

it('recovers all pending requests through the local painter when a worker fails or hangs', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { pool, slots: [a] } = setup(1);
  const work = Array.from({ length: 8 }, () => pool.paint(room, 7, settings, () => true));
  vi.advanceTimersByTime(10000);
  expect(await Promise.all(work)).toEqual(Array(8).fill(undefined));
  expect(a.terminate).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledOnce();
  expect(await pool.paint(room, 8, settings, () => true)).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it('sends the exact entrance grid once per painting slot and changes it on same-seed replacement', async () => {
  const { pool, slots: [first, second] } = setup();
  const tile = { ...room, entranceParts: [{ ...room, entranceOrigin: { x: -310, y: 160 } }] };
  const world = { id: 1, size: 70, pixels: new Uint32Array(70 * 48), layers: [] };
  const current = () => true;
  const jobs = Array.from({ length: 4 }, () => pool.paint(tile, 7, settings, current, world));
  const next = { ...world, id: 2 };
  jobs.push(pool.paint(tile, 7, settings, current, next));
  for (const worker of [first, second]) {
    expect(worker.sent[0].entrance).toEqual({ input: world, id: 1, parts: tile.entranceParts });
    expect(worker.sent[1].entrance).toEqual({ id: 1, parts: tile.entranceParts });
  }
  expect(first.sent[2].entrance?.input).toBe(next);
  expect(await pool.paint(tile, 7, settings, current)).toBeUndefined();
  expect(await pool.paint(room, 7, settings, current, world)).toBeUndefined();
  pool.dispose();
  expect(await Promise.all(jobs)).toEqual(Array(5).fill(undefined));
});

it('releases painting capacity before encoding and discards obsolete cache writes', async () => {
  const { pool, slots: [slot] } = setup(1);
  const save = vi.fn(async () => {});
  let current = true;
  const jobs = Array.from({ length: 5 }, () => pool.paint(room, 7, settings, () => current, undefined, save));
  expect(slot.sent).toHaveLength(4);
  const publish = async (i: number) => {
    const bitmap = { close: vi.fn() };
    expect(slot.sent[i].stream).toBe(true);
    slot.onmessage({ data: { id: slot.sent[i].id, result: { bitmap }, encoding: true } });
    expect((await jobs[i])?.bitmap).toBe(bitmap);
  };
  await publish(0);
  expect(slot.sent).toHaveLength(5);
  await publish(1);
  const blob = new Blob(['encoded']);
  const finish = (i: number) => slot.onmessage({ data: { id: slot.sent[i].id, encoded: true, width: 8, height: 9, blob } });
  finish(1);
  finish(1);
  current = false;
  finish(0);
  expect(save).toHaveBeenCalledExactlyOnceWith(blob, 8, 9);
  pool.dispose();
  await Promise.all(jobs);
});

it('lets exact streamed caves overtake queued shops without bypassing the painter limit', async () => {
  const { pool, slots: [slot] } = setup(1, true);
  const paint = (key: string, size = 8) => pool.paint({ ...room, key, width: size, height: size }, 7,
    settings, () => true, undefined, async () => {});
  const jobs = Array.from({ length: 14 }, () => paint('coalmine/shop'));
  jobs.push(paint('general/watercave_layout_5', 512), paint('general/cavern', 512));
  expect(slot.sent).toHaveLength(12);
  slot.reply(0);
  expect(slot.sent[12].scene.key).toBe('general/watercave_layout_5');
  slot.reply(1);
  expect(slot.sent[13].scene.key).toBe('general/cavern');
  slot.reply(2);
  expect(slot.sent[14].scene.key).toBe('coalmine/shop');
  pool.dispose();
  await Promise.all(jobs);
});
