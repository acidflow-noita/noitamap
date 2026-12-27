import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generationCacheDB } from './helpers/generation-cache-db';
import { generationSeason } from '../src/worldgen/generation-season';

let idle: () => Promise<void>;
let fixture: ReturnType<typeof generationCacheDB>;
let api: typeof import('../src/telescope/tile-cache');
const key = '42-all|p-';
const hardware = { deviceMemory: 8, maxTouchPoints: 0 };
const ready = 'noitamap.generation.previous-ready', used = 'noitamap.generation.previous-used';
const marked = (name: string) => performance.getEntriesByName(name).length;

function generated() {
  return {
    seed: 42, skyStartedAt: 1234, worldCacheKey: 'live', dailySeed: false, gameMode: 'normal', ngPlus: 0,
    isNGP: false, worldSize: 70, worldCenter: 35, parallelWorlds: [-1, 0, 1],
    tileLayers: [{ biomeName: 'mine', buffer: new Uint8Array([9, 1]), validChunks: new Set(['2,3']),
      chunkBasePos: { x: 2, y: 3 } }],
    biomeData: { w: 70, h: 48, pixels: new Uint32Array(70 * 48).fill(453), orbs: [{ x: 4, y: 5 }] },
    calendar: { month: new Date().getMonth() + 1, day: new Date().getDate() },
    poisByPW: { '0,0': [{ type: 'chest', x: 13, y: 24,
      items: [{ type: 'wand', x: 14, y: 33, cards: ['LIGHT'], missing: undefined, value: NaN }] }] },
    pixelScenesByPW: { '0,0': [{ x: 0, y: 9, width: 5, height: 7, key: 'mine', name: 'mine', variantKey: 'v1' }] },
  };
}
function previous() {
  return { cacheKey: fixture.header().cacheKey, seed: 42, gameMode: 'normal', ngPlus: 0, skyStartedAt: 1234 };
}
beforeEach(async () => {
  vi.resetModules();
  fixture = generationCacheDB();
  api = await import('../src/telescope/tile-cache');
  vi.stubGlobal('window', { location: { search: '?terrain=gpu' }, matchMedia: () => ({ matches: false }) });
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('navigator', { ...hardware });
  vi.stubGlobal('requestIdleCallback', vi.fn(callback => { idle = callback; return 1; }));
  vi.stubGlobal('cancelIdleCallback', vi.fn());
});
afterEach(() => {
  performance.clearMarks(ready);
  performance.clearMarks(used);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  [2, 14, 2, 14], [3, 29, 4, 4], [4, 30, 5, 1],
  [6, 19, 6, 25], [8, 24, 8, 24], [12, 24, 12, 26],
])('uses the same live POIs only within the event beginning %i/%i', async (month, day, endMonth, endDay) => {
  const first = new Date(2026, month - 1, day, 12), last = new Date(2026, endMonth - 1, endDay, 12);
  const before = new Date(2026, month - 1, day - 1, 12), after = new Date(2026, endMonth - 1, endDay + 1, 12);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(before);
    expect(generationSeason()).toBe('');
    await api.cacheGeneration(key, 42, generated());
    vi.setSystemTime(first);
    expect(generationSeason()).not.toBe('');
    const notify = vi.fn();
    expect(await api.getCachedGeneration(key, notify)).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    await api.cacheGeneration(key, 42, generated());
    vi.setSystemTime(last);
    expect((await api.getCachedGeneration(key))?.calendar).toEqual({ month, day });
    vi.setSystemTime(after);
    expect(generationSeason()).toBe('');
    const range = vi.spyOn(IDBKeyRange, 'bound');
    expect(await api.getCachedGeneration(key, notify)).toBeNull();
    expect(range).not.toHaveBeenCalled(); // No POI page requests.
    expect(notify).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it.each(['packed', 'full'])('does not publish a prior %s header across local Christmas midnight', async mode => {
  if (mode === 'packed') vi.stubGlobal('navigator', { hardwareConcurrency: 8, maxTouchPoints: 0 });
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 26, 23, 59, 59));
    await api.cacheGeneration(key, 42, mode === 'packed' ? packedWorld() : generated());
    api.readAheadGeneration(previous(), new AbortController().signal);
    await idle();
    expect(marked(ready)).toBe(1);
    vi.setSystemTime(new Date(2026, 11, 27));
    const notify = vi.fn();
    expect(await api.getCachedGeneration(key, notify)).toBeNull();
    expect(notify).not.toHaveBeenCalled();
    expect(marked(used)).toBe(0);
    api.readAheadGeneration(previous(), new AbortController().signal);
    await idle();
    expect(marked(ready)).toBe(1); // A new idle read rejects the same stale entry.
  } finally { vi.useRealTimers(); }
});

it('rejects a live scan stamped with an earlier page-load season by an older client', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 26, 23, 59));
    await api.cacheGeneration(key, 42, { ...generated(), calendar: { month: 12, day: 23 } });
    vi.setSystemTime(new Date(2026, 11, 27));
    expect(await api.getCachedGeneration(key)).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('keeps ordinary snapshots across days and published metadata on its original calendar', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 20, 12));
    await api.cacheGeneration(key, 42, generated());
    vi.setSystemTime(new Date(2026, 11, 27, 12));
    expect((await api.getCachedGeneration(key))?.calendar).toEqual({ month: 12, day: 20 });
    await api.cacheGeneration(key, 42, { ...generated(), tileLayers: [], dailySeed: true,
      calendar: { month: 12, day: 26 } });
    const notify = vi.fn();
    expect((await api.getCachedGeneration(key, notify))?.calendar).toEqual({ month: 12, day: 26 });
    expect(notify).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('hands one independent snapshot to one owner, preserving nested POIs, pixels and scene variants', async () => {
  const live = generated();
  await api.cacheGeneration(key, 42, live);
  const baseline = await api.getCachedGeneration(key);
  live.poisByPW['0,0'][0].items[0].cards[0] = 'mutated';
  live.tileLayers[0].buffer.fill(25);
  const lease = new AbortController();
  const release = api.readAheadGeneration(previous(), lease.signal);
  await idle();
  expect(marked(ready)).toBe(1);
  lease.abort(); // the next foreground request now owns the choice
  const notify = vi.fn();
  const [first, sibling] = await Promise.all([api.getCachedGeneration(key, notify), api.getCachedGeneration(key, notify)]);
  expect(first).toStrictEqual(baseline);
  expect(sibling).toStrictEqual(baseline);
  expect(notify).toHaveBeenCalledTimes(2);
  for (const [preview] of notify.mock.calls) {
    expect(preview).toEqual({ seed: 42, skyStartedAt: 1234, gameMode: 'normal', ngPlus: 0,
      worldSize: 70, parallelWorlds: [-1, 0, 1], groupSizes: [['0,0', 1]],
      entrance: { center: 35, pixels: generated().biomeData.pixels } });
    preview.entrance.pixels[0] = 999;
    preview.parallelWorlds.pop();
    preview.groupSizes[0][1]++;
  }
  expect(first).toStrictEqual(baseline);
  expect(sibling).toStrictEqual(baseline);
  expect(marked(used)).toBe(1);
  first.poisByPW['0,0'][0].items[0].cards.pop();
  first.tileLayers[0].buffer.fill(0);
  first.biomeData.pixels[0] = 0;
  first.biomeData.orbs[0].x = 0;
  first.pixelScenesByPW['0,0'][0].variantKey = 'changed';
  expect(sibling).toStrictEqual(baseline);
  expect(await api.getCachedGeneration(key, notify)).toStrictEqual(baseline);
  expect(marked(used)).toBe(1);
  release?.();
});

it('omits oversized preview hints without making ordinary cache restoration depend on them', async () => {
  const live = generated();
  await api.cacheGeneration(key, 42, { ...live, parallelWorlds: Array.from({ length: 130 }, (_, i) => i),
    poisByPW: { ['0'.repeat(200)]: live.poisByPW['0,0'] } });
  const notify = vi.fn();
  expect((await api.getCachedGeneration(key, notify))?.seed).toBe(42);
  expect(notify).toHaveBeenCalledWith({ seed: 42, skyStartedAt: 1234, gameMode: 'normal', ngPlus: 0 });
});

it('checks the exact committed write, including a same-millisecond replacement in another tab', async () => {
  const stamp = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(stamp);
  await api.cacheGeneration(key, 42, generated());
  api.readAheadGeneration(previous(), new AbortController().signal);
  await idle();
  const replacement = generated();
  replacement.poisByPW['0,0'][0].x = 999;
  await api.cacheGeneration(key, 42, replacement);
  const loaded = await api.getCachedGeneration(key, () => {});
  expect(marked(ready)).toBe(1);
  expect(marked(used)).toBe(0);
  expect(loaded.poisByPW['0,0'][0].x).toBe(999);
});

it('never waits for or publishes a read still in progress during a replacement', async () => {
  await api.cacheGeneration(key, 42, generated());
  const controller = new AbortController();
  api.readAheadGeneration(previous(), controller.signal);
  const reading = idle();
  controller.abort();
  const loaded = await api.getCachedGeneration(key, () => {});
  await reading;
  expect(loaded?.seed).toBe(42);
  expect(marked(ready)).toBe(0);
  expect(marked(used)).toBe(0);
});

it('a cache-only report cannot take the image or mutate the snapshot for a foreground request', async () => {
  await api.cacheGeneration(key, 42, generated());
  api.readAheadGeneration(previous(), new AbortController().signal);
  await idle();
  const report = await api.getCachedGeneration(key);
  report.poisByPW['0,0'][0].items[0].cards.length = 0;
  expect(marked(used)).toBe(0);
  const loaded = await api.getCachedGeneration(key, () => {});
  expect(loaded.poisByPW['0,0'][0].items[0].cards).toEqual(['LIGHT']);
  expect(marked(used)).toBe(1);
});

it.each(['header', 'page', 'nonce'])('discards a snapshot after loss of the %s', async part => {
  await api.cacheGeneration(key, 42, generated());
  api.readAheadGeneration(previous(), new AbortController().signal);
  await idle();
  const missing = [...fixture.records.entries()].find(([, { cacheKey: k }]) =>
    part === 'header' ? k[2] === -1 && k.length === 3 : part === 'page' ? k[2] === 0 : k.length === 4)!;
  fixture.records.delete(missing[0]);
  const loaded = await api.getCachedGeneration(key, () => {});
  expect(marked(ready)).toBe(1);
  expect(marked(used)).toBe(0);
  if (part === 'nonce') expect(loaded?.seed).toBe(42); // ordinary compatible read
  else expect(loaded).toBeNull();
});

it.each(['clock', 'mode', 'seed', 'level', 'expired', 'cancelled', 'legacy', 'oversized', 'malformed'])(
  'skips read-ahead when the committed snapshot is %s or disagrees with its owner', async condition => {
    await api.cacheGeneration(key, 42, generated());
    const header = [...fixture.records.values()].find(record => record.format)!;
    const identity = previous(), signal = new AbortController();
    if (condition === 'clock') identity.skyStartedAt++;
    if (condition === 'mode') identity.gameMode = 'nightmare';
    if (condition === 'seed') identity.seed++;
    if (condition === 'level') identity.ngPlus++;
    if (condition === 'expired') header.timestamp = header.value.timestamp = 0;
    if (condition === 'legacy') delete header.nonce;
    if (condition === 'oversized') header.value.sage = new Array(100).fill(new Uint8Array(1024 * 1024));
    if (condition === 'malformed') header.arrays[0].length++;
    const cancel = api.readAheadGeneration(identity, signal.signal);
    if (condition === 'cancelled') signal.abort();
    await idle();
    expect(marked(ready)).toBe(0);
    cancel?.();
  });

it.each([{ deviceMemory: 4 }, { deviceMemory: undefined }, { maxTouchPoints: 1 }])(
  'adds no keys or idle work for constrained hardware %o', async overrides => {
    vi.stubGlobal('navigator', { ...hardware, ...overrides });
    await api.cacheGeneration(key, 42, generated());
    api.readAheadGeneration(previous(), new AbortController().signal);
    expect(requestIdleCallback).not.toHaveBeenCalled();
    expect([...fixture.records.values()].some(v => v.nonce)).toBe(false);
  });

it.each(['daily', 'baked', 'comparison', 'light'])('never adds a witness for a %s save', async kind => {
  const live = generated();
  if (kind === 'daily') live.dailySeed = true;
  if (kind === 'comparison') live.worldCacheKey = '';
  if (kind === 'light') live.parallelWorlds = [0];
  await api.cacheGeneration(key, 42, live, kind === 'baked' ? 'publication' : undefined);
  expect([...fixture.records.values()].some(v => v.nonce)).toBe(false);
});

function packedWorld() {
  const base = generated(), width = 256, mapH = 512;
  const layer = { ...base.tileLayers[0], width, mapH, buffer: new Uint8Array(3 * width * (mapH + 4)).fill(255) };
  return { ...base, tileLayers: [layer], pixelScenesByPW: {
    '0,0': Array.from({ length: 4100 }, (_, i) => ({ ...base.pixelScenesByPW['0,0'][0], x: 15 * i })),
  } };
}
const unknownDesktop = { maxTouchPoints: 0, hardwareConcurrency: 8 };

it('defers a compact previous world until one foreground reader verifies it and yields between groups', async () => {
  vi.stubGlobal('navigator', unknownDesktop);
  await api.cacheGeneration(key, 42, packedWorld());
  const baseline = await api.getCachedGeneration(key);
  const resume = vi.fn(async () => {});
  vi.stubGlobal('scheduler', { yield: resume });
  let time = performance.now();
  vi.spyOn(performance, 'now').mockImplementation(() => time += 9);
  const close = api.readAheadGeneration(previous(), new AbortController().signal);
  await idle();
  expect(marked(ready)).toBe(1);
  expect(resume).not.toHaveBeenCalled();
  expect(await api.getCachedGeneration('wrong-key', vi.fn())).toBeNull();
  const inspect = vi.fn();
  const [first, second] = await Promise.all([api.getCachedGeneration(key, inspect), api.getCachedGeneration(key, inspect)]);
  expect(resume).toHaveBeenCalled();
  expect(marked(used)).toBe(1);
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(first).toStrictEqual(baseline);
  expect(second).toStrictEqual(baseline);
  first.tileLayers[0].buffer.fill(0);
  first.pixelScenesByPW['0,0'][7].x++;
  expect(second).toStrictEqual(baseline);
  close?.();
});

it.each(['nonce', 'replacement', 'limit', 'uncompressed', 'cancelled'])(
  'uses normal storage after a compact previous snapshot fails its %s guard', async cause => {
    vi.stubGlobal('navigator', unknownDesktop);
    const map = cause === 'uncompressed' ? generated() : packedWorld();
    await api.cacheGeneration(key, 42, map);
    const header = [...fixture.records.values()].find(record => record.format)!;
    if (cause === 'limit') header.value.sage = new Uint8Array(16 * 1024 * 1024);
    const controller = new AbortController();
    const close = api.readAheadGeneration(previous(), controller.signal);
    if (cause === 'cancelled') controller.abort();
    await idle();
    expect(marked(ready)).toBe(cause === 'nonce' || cause === 'replacement' ? 1 : 0);
    if (cause === 'nonce') {
      const witness = [...fixture.records.entries()].find(([, r]) => r.cacheKey.length === 4)!;
      fixture.records.delete(witness[0]);
    }
    if (cause === 'replacement') {
      map.poisByPW['0,0'][0].x = 901;
      await api.cacheGeneration(key, 42, map);
    }
    const current = await api.getCachedGeneration(key, vi.fn());
    expect(current.poisByPW['0,0'][0].x).toBe(map.poisByPW['0,0'][0].x);
    expect(marked(used)).toBe(0);
    close?.();
  });

it.each([{ hardwareConcurrency: 4 }, { maxTouchPoints: 1 }, { deviceMemory: 4 }, { coarse: true }])(
  'does no extra work on touch, coarse-pointer and constrained clients %o', async changes => {
    vi.stubGlobal('navigator', { ...unknownDesktop, ...changes });
    if ('coarse' in changes) vi.stubGlobal('window', { location: { search: '?terrain=gpu' }, matchMedia: () => ({ matches: true }) });
    await api.cacheGeneration(key, 42, packedWorld());
    api.readAheadGeneration(previous(), new AbortController().signal);
    expect(requestIdleCallback).not.toHaveBeenCalled();
    expect([...fixture.records.values()].some(r => r.nonce)).toBe(false);
  });

it.each(['delivered', 'lost'] as const)('commits the same snapshot when the worker reply is %s', async state => {
  const { sharePOIPages } = await import('../src/telescope/generation-page');
  const { packedSnapshot, writePackedSnapshot } = await import('../src/telescope/snapshot-storage');
  const world = generated();
  await api.cacheGeneration(key, 42, world);
  const before = await api.getCachedGeneration(key);
  const read = sharePOIPages(world.poisByPW);
  read('0,0', 0);
  const writer = vi.fn(async (...args: Parameters<typeof packedSnapshot>) => {
    const value = packedSnapshot(...args);
    const packet = structuredClone(value, { transfer: [value.entry.tileLayers[0].buffer!] });
    if (state === 'lost') throw Error('worker stopped');
    await writePackedSnapshot(packet);
  });
  await api.cacheGeneration(key, 42, world, undefined, read, writer);
  expect(writer).toHaveBeenCalledOnce();
  expect(await api.getCachedGeneration(key)).toStrictEqual(before);
  expect(world.tileLayers[0].buffer.byteLength).toBe(2);
});

it.each(['delivered', 'wrong seed', 'busy', 'lost'] as const)('preserves the original when snapshot ports are %s', async state => {
  const { layoutSnapshot, worldSnapshot } = await import('../src/telescope/snapshot-inputs');
  const { sharePOIPages } = await import('../src/telescope/generation-page');
  const { packedSnapshot, writePackedSnapshot } = await import('../src/telescope/snapshot-storage');
  const world = generated();
  await api.cacheGeneration(key, 42, world);
  const before = await api.getCachedGeneration(key);
  const read = vi.fn(sharePOIPages(world.poisByPW));
  const layout = layoutSnapshot(42, world.tileLayers as any)!;
  const rooms = worldSnapshot(state === 'wrong seed' ? 43 : 42, 0, 1,
    [read('0,0', 0)], world.pixelScenesByPW['0,0'] as any)!;
  const inputs = structuredClone({ layout, worlds: [rooms], layers: 1 }, { transfer: [layout, rooms] });
  const writer = vi.fn((...args: Parameters<typeof packedSnapshot>) => {
    if (state === 'busy') return;
    const packet = structuredClone(packedSnapshot(...args), { transfer: [inputs.layout, ...inputs.worlds] });
    if (state === 'lost') return Promise.reject(Error('Worker lost'));
    return writePackedSnapshot(packet).then(() => {});
  });
  performance.clearMarks('noitamap.generation.snapshot-relayed');
  await api.cacheGeneration(key, 42, world, undefined, read, writer, inputs);
  expect(writer).toHaveBeenCalledOnce();
  expect(marked('noitamap.generation.snapshot-relayed')).toBe(state === 'delivered' ? 1 : 0);
  expect(await api.getCachedGeneration(key)).toStrictEqual(before);
  if (state === 'delivered') expect(read).toHaveBeenCalledOnce();
  expect([...world.tileLayers[0].buffer]).toEqual([9, 1]);
});
