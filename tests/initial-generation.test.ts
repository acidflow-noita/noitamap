// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { parseURL } from '../src/data_sources/url';
import { NIGHTMARE_DEFAULT_SEED } from '../src/data_sources/tile_data';
import { fetchDailySeed, fetchPreviousDailySeed } from '../src/data_sources/daily_seed';
import { beginDynamicRequest, generationToken } from '../src/initial-daily';
import { checkEditedSeed, generationSettings, startInitialGeneration, takeInitialGeneration } from '../src/initial-generation';
import { checkGenerationMiss, getCachedGeneration } from '../src/telescope/tile-cache';
import { prepareScenePixelInputs } from '../src/telescope/prepared-scene-pixels';
import { initTelescope, prewarmParallelWorlds } from '../src/telescope/telescope-adapter';
import { encodePillarFlags, PILLAR_FLAG_ORDER } from '../src/pillars-unlocks';
import { previousTerrain } from '../src/opening-workers';

vi.mock('../src/data_sources/daily_seed', () => ({
  fetchDailySeed: vi.fn(async () => 100), fetchPreviousDailySeed: vi.fn(async () => 99),
}));
vi.mock('../src/telescope/prepared-scene-pixels', () => ({ prepareScenePixelInputs: vi.fn() }));
vi.mock('../src/telescope/tile-cache', () => ({ checkGenerationMiss: vi.fn(), getCachedGeneration: vi.fn() }));
vi.mock('../src/telescope/telescope-cache-version', () => ({ TELESCOPE_VERSION: 'current' }));
vi.mock('../src/telescope/telescope-adapter', () => ({ initTelescope: vi.fn(async () => {}), prewarmParallelWorlds: vi.fn() }));

const read = vi.mocked(getCachedGeneration);
const viewer = {} as import('../src/app_osd').AppOSD;
function start(url: string, osd = viewer) {
  history.replaceState(null, '', '/?' + url);
  const route = parseURL();
  return startInitialGeneration(route, Promise.resolve({ osd, map: route.map ?? 'dynamic-main-branch' }), generationToken);
}
beforeEach(() => {
  vi.clearAllMocks();
  read.mockReset().mockResolvedValue(null);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('noitamap-telescope-version', 'current');
});

it.each([
  'm=regular-main-branch&se=42', 'm=dy', 'se=42&ds=1',
  'se=42&bake=local', 'm=dy&se=100', 'm=dy&se=99', 'm=dngp&ng=1&se=99',
  'm=nightmare-dynamic-main-branch&se=' + NIGHTMARE_DEFAULT_SEED,
])('leaves a static, Daily or non-live request alone (%s)', async url => {
  await start(url);
  expect(read).not.toHaveBeenCalled();
  expect(initTelescope).not.toHaveBeenCalled();
  expect(prepareScenePixelInputs).not.toHaveBeenCalled();
  expect(prewarmParallelWorlds).not.toHaveBeenCalled();
});

it.each(['stale', null])('warms only immutable live inputs on a %s cache receipt', async version => {
  if (version) localStorage.setItem('noitamap-telescope-version', version);
  else localStorage.removeItem('noitamap-telescope-version');
  await start('m=dy&se=42&u=AQAAAAA');
  expect(fetchDailySeed).toHaveBeenCalledOnce();
  expect(fetchPreviousDailySeed).toHaveBeenCalledOnce();
  expect(initTelescope).toHaveBeenCalledExactlyOnceWith({ presentationOnly: true });
  expect(prepareScenePixelInputs).toHaveBeenCalledOnce();
  expect(prewarmParallelWorlds).toHaveBeenCalledExactlyOnceWith();
  expect(read).not.toHaveBeenCalled();
  expect(localStorage.getItem('noitamap-telescope-version')).toBe(version);
  expect(localStorage.getItem('noitamap-unlocks')).toBeNull();
});

it('starts the cold Firefox link with the scanners after excluding published maps and a previous camera', async () => {
  const desktop = vi.spyOn(await import('../src/telescope/parallel-pipeline'), 'useParallelPipeline').mockReturnValue(true);
  const firefox = vi.spyOn(await import('../src/telescope/opening-camera'), 'canRestoreOpeningTerrain').mockReturnValue(true);
  const warm = vi.spyOn(await import('../src/telescope/instant-terrain-backend'), 'prewarmInstantTerrain')
    .mockResolvedValue(true);
  vi.stubGlobal('WebGL2RenderingContext', class {});
  vi.stubGlobal('Worker', class {});
  vi.doMock('../src/telescope/terrain-shader-prewarm', () => ({}));
  try {
    await start('m=dy&se=42'); // Current version still checks the live cache.
    localStorage.clear();
    await start('m=regular-main-branch&se=42');
    await start('m=dy&se=100');
    await start('m=dy&se=99');
    await start('m=dngp&ng=1&se=42');
    await start('m=dy&se=42&terrain-presentation=worker');
    sessionStorage.setItem(previousTerrain, JSON.stringify(['world', 8192, 42]));
    await start('m=dy&se=42');
    sessionStorage.clear();
    firefox.mockReturnValue(false);
    await start('m=dy&se=42');
    firefox.mockReturnValue(true);
    desktop.mockReturnValue(false);
    await start('m=dy&se=42');
    desktop.mockReturnValue(true);
    await vi.dynamicImportSettled();
    expect(warm).not.toHaveBeenCalled();
    vi.mocked(prewarmParallelWorlds).mockClear();
    await start('m=dy&se=42');
    await vi.dynamicImportSettled();
    expect(warm).toHaveBeenCalledOnce();
    expect(vi.mocked(prewarmParallelWorlds).mock.invocationCallOrder[0]).toBeLessThan(warm.mock.invocationCallOrder[0]);
  } finally {
    desktop.mockRestore(); firefox.mockRestore(); warm.mockRestore();
    vi.unstubAllGlobals();
    vi.doUnmock('../src/telescope/terrain-shader-prewarm');
  }
});

it('leaves fresh Daily and unknown previous publications to the main request', async () => {
  localStorage.clear();
  await start('m=dy&se=100');
  await start('m=dy&se=99');
  vi.mocked(fetchPreviousDailySeed).mockResolvedValueOnce(null);
  await start('m=dy&se=42');
  expect(read).not.toHaveBeenCalled();
  expect(initTelescope).not.toHaveBeenCalled();
  expect(prepareScenePixelInputs).not.toHaveBeenCalled();
  expect(prewarmParallelWorlds).not.toHaveBeenCalled();
});

it('starts the same-tab snapshot during revalidation without publishing a seed or changing unlocks', async () => {
  const enabled = vi.spyOn(await import('../src/telescope/parallel-pipeline'), 'useParallelPipeline').mockReturnValue(true);
  sessionStorage.setItem(previousTerrain, JSON.stringify(['last-world', 8192, 42]));
  let resume!: (seed: number) => void;
  vi.mocked(fetchDailySeed).mockReturnValueOnce(new Promise(resolve => { resume = resolve; }));
  const saved = { seed: 42, tileLayers: [{}] };
  read.mockResolvedValueOnce(saved);
  try {
    const pending = start('m=dy&se=42&u=AQAAAAA');
    await Promise.resolve();
    const key = '42-sea_lava|p-';
    expect(read).toHaveBeenCalledExactlyOnceWith(key, expect.any(Function), expect.any(String));
    expect(prepareScenePixelInputs).not.toHaveBeenCalled();
    expect(initTelescope).not.toHaveBeenCalled();
    expect(prewarmParallelWorlds).not.toHaveBeenCalled();
    expect(localStorage.getItem('noitamap-unlocks')).toBeNull();
    const owner = beginDynamicRequest();
    resume(100);
    await pending;
    expect(await takeInitialGeneration(viewer, owner, key)(key)).toBe(saved);
    expect(read).toHaveBeenCalledOnce();
    expect(takeInitialGeneration(viewer, owner, key)).toBe(getCachedGeneration);
  } finally { enabled.mockRestore(); }
});

it('does not hand a speculative custom snapshot to a new Daily of the same number', async () => {
  const enabled = vi.spyOn(await import('../src/telescope/parallel-pipeline'), 'useParallelPipeline').mockReturnValue(true);
  try {
    sessionStorage.setItem(previousTerrain, JSON.stringify(['last-world', 8192, 100]));
    await start('m=dy&se=100');
    expect(read).toHaveBeenCalledOnce();
    expect(initTelescope).not.toHaveBeenCalled();
    expect(takeInitialGeneration(viewer, beginDynamicRequest(), '100-all|p-|daily-loadout-v1')).toBe(getCachedGeneration);
  } finally { enabled.mockRestore(); }
});

it('drops an unused same-tab snapshot when a bake takes over', async () => {
  const enabled = vi.spyOn(await import('../src/telescope/parallel-pipeline'), 'useParallelPipeline').mockReturnValue(true);
  vi.useFakeTimers();
  try {
    sessionStorage.setItem(previousTerrain, JSON.stringify(['last-world', 8192, 100]));
    await start('m=dy&se=100');
    expect(read).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
    expect(takeInitialGeneration(viewer, beginDynamicRequest(), '100-all|p-')).toBe(getCachedGeneration);
  } finally { enabled.mockRestore(); vi.useRealTimers(); }
});

it('starts the exact NG+ read while controls load and passes the same pending snapshot to the first request', async () => {
  const key = '42-sea_lava|p1:' + PILLAR_FLAG_ORDER[0] + '|ng-plus-7|snowchasm-items-v1';
  const flags = encodePillarFlags([PILLAR_FLAG_ORDER[0]]);
  const header = { seed: 42, ngPlus: 7, skyStartedAt: 123 };
  let complete!: (value: object) => void;
  read.mockImplementationOnce(async (_, observe) => {
    observe?.(header);
    return new Promise(resolve => { complete = resolve; });
  });
  await start('m=dngp&se=42&u=AQAAAAA&p=' + flags + '&ng=7');
  expect(read).toHaveBeenCalledExactlyOnceWith(key, expect.any(Function), expect.any(String));
  await vi.waitFor(() => expect(initTelescope).toHaveBeenCalledExactlyOnceWith({ presentationOnly: true }));
  expect(fetchPreviousDailySeed).not.toHaveBeenCalled();
  expect(prewarmParallelWorlds).not.toHaveBeenCalled();
  expect(localStorage.getItem('noitamap-unlocks')).toBeNull();
  expect(generationSettings(false).unlockKey).toBe('sea_lava|p1:' + PILLAR_FLAG_ORDER[0]);
  expect(localStorage.getItem('noitamap-unlocks')).toBe('AQAAAAA');
  const notify = vi.fn(), token = beginDynamicRequest();
  const selected = takeInitialGeneration(viewer, token, key)(key, notify);
  expect(notify).toHaveBeenCalledExactlyOnceWith(header);
  const generation = { ...header, tileLayers: [{}] };
  complete(generation);
  expect(await selected).toBe(generation);
  expect(read).toHaveBeenCalledOnce();
  expect(takeInitialGeneration(viewer, token, key)).toBe(getCachedGeneration);
});

it('forwards a late header to its owner, including on a custom Nightmare seed', async () => {
  let report!: NonNullable<Parameters<typeof getCachedGeneration>[1]>;
  read.mockImplementationOnce(async (_, observe) => { report = observe!; return null; });
  await start('m=nightmare-dynamic-main-branch&se=0&u=none');
  const key = '0-|p-|nightmare-wang-v3|snowchasm-items-v1';
  expect(fetchDailySeed).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledExactlyOnceWith(key, expect.any(Function), expect.any(String));
  const notify = vi.fn();
  const restoring = takeInitialGeneration(viewer, beginDynamicRequest(), key)(key, notify);
  report({ seed: 0, gameMode: 'nightmare', ngPlus: 0 });
  expect(notify).toHaveBeenCalledOnce();
  expect(await restoring).toBeNull();
  expect(read).toHaveBeenCalledOnce();
});

it('never reads if another request wins during Daily discovery or the viewer falls back', async () => {
  const pending = start('m=dy&se=42');
  beginDynamicRequest();
  await pending;
  await startInitialGeneration(parseURL(), Promise.resolve({ osd: viewer, map: 'regular-main-branch' }), generationToken);
  expect(read).not.toHaveBeenCalled();
});

it('drops an early snapshot and its pending marker header if the season changes before handoff', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date(2026, 11, 26, 23, 59, 59));
    read.mockImplementationOnce(async (_, notify) => { notify?.({ seed: 42, ngPlus: 0, skyStartedAt: 1 }); return {}; });
    await start('m=dy&se=42');
    expect(read).toHaveBeenCalledOnce();
    vi.setSystemTime(new Date(2026, 11, 27));
    const key = '42-all|p-', notify = vi.fn();
    const selected = takeInitialGeneration(viewer, beginDynamicRequest(), key);
    expect(selected).toBe(getCachedGeneration);
    expect(await selected(key, notify)).toBeNull();
    expect(notify).not.toHaveBeenCalled();
  } finally { vi.useRealTimers(); }
});

it('discards the early snapshot for a different viewer, key or request owner', async () => {
  const key = '42-all|p-';
  await start('m=dy&se=42');
  const token = beginDynamicRequest();
  expect(takeInitialGeneration({}, token, key)).toBe(getCachedGeneration);
  expect(takeInitialGeneration(viewer, token, key + '|lm')).toBe(getCachedGeneration);
  await start('m=dy&se=42');
  beginDynamicRequest();
  expect(takeInitialGeneration(viewer, beginDynamicRequest(), key)).toBe(getCachedGeneration);
});

it('primes immutable room textures only for a matching desktop reload and ignores a rejected hint', async () => {
  const painter = vi.fn(async () => { throw new Error('unavailable'); });
  vi.doMock('../src/telescope/room-art', () => ({}));
  vi.doMock('../src/telescope/room-materials', () => ({}));
  vi.doMock('../src/telescope/terrain-scenes', () => ({ loadSceneMaterialPainter: painter }));
  const enabled = vi.spyOn(await import('../src/telescope/parallel-pipeline'), 'useParallelPipeline').mockReturnValue(true);
  const prior = vi.spyOn(await import('../src/telescope/instant-terrain-backend'), 'preloadPreviousTerrain')
    .mockReturnValueOnce(undefined).mockReturnValue('saved');
  try {
    await start('m=dy&se=42');
    await vi.dynamicImportSettled();
    expect(painter).not.toHaveBeenCalled();
    await start('m=dy&se=42');
    await vi.dynamicImportSettled();
    expect(painter).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    enabled.mockRestore();
    prior.mockRestore();
    vi.doUnmock('../src/telescope/room-art');
    vi.doUnmock('../src/telescope/room-materials');
    vi.doUnmock('../src/telescope/terrain-scenes');
  }
});

it('uses the final confirmed miss and its optional desktop scan only once', async () => {
  vi.useFakeTimers();
  try {
    const target = {}, key = '42-all|p-';
    history.replaceState(null, '', '/?m=dy&u=all');
    const before = location.href, owner = generationToken;
    vi.mocked(checkGenerationMiss).mockResolvedValueOnce(true);
    checkEditedSeed(target, 41);
    await vi.advanceTimersByTimeAsync(45);
    const world = { take: vi.fn(), cancel: vi.fn() }, scan = vi.fn(() => world);
    checkEditedSeed(target, 42, scan);
    await vi.advanceTimersByTimeAsync(79);
    expect(checkGenerationMiss).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(checkGenerationMiss).toHaveBeenCalledExactlyOnceWith(key);
    await vi.advanceTimersByTimeAsync(259);
    expect(scan).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(scan).toHaveBeenCalledOnce();
    expect(location.href).toBe(before);
    expect(generationToken).toBe(owner);
    expect(initTelescope).not.toHaveBeenCalled();
    const token = beginDynamicRequest();
    expect(takeInitialGeneration({}, token, key)).toBe(getCachedGeneration);
    const edit = {};
    expect(await takeInitialGeneration(target, token, key, undefined, edit)(key)).toBeNull();
    expect(edit).toEqual({ world });
    expect(world.cancel).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(takeInitialGeneration(target, token, key)).toBe(getCachedGeneration);
  } finally { vi.useRealTimers(); }
});

it.each(['legacy hit', 'storage error', 'in flight', 'instant submit', 'superseded', 'expired', 'daily', 'changed save'])(
  'leaves the validated read in charge for %s', async reason => {
    vi.useFakeTimers();
    try {
      const target = {}, test = vi.mocked(checkGenerationMiss);
      history.replaceState(null, '', '/?m=dy&u=AQAAAAA');
      const key = '42-' + generationSettings(false, true).unlockKey;
      if (reason === 'storage error') test.mockRejectedValueOnce(new Error('unavailable'));
      else if (reason === 'in flight') test.mockReturnValueOnce(new Promise<boolean>(() => {}));
      else if (reason !== 'instant submit') test.mockResolvedValueOnce(reason !== 'legacy hit');
      const world = { take: vi.fn(), cancel: vi.fn() }, scan = vi.fn(() => world);
      checkEditedSeed(target, 42, scan, true);
      if (reason !== 'instant submit') await vi.advanceTimersByTimeAsync(160);
      if (reason === 'expired') await vi.advanceTimersByTimeAsync(1001);
      if (reason === 'superseded') beginDynamicRequest();
      const nextKey = reason === 'daily' ? key + '|daily-loadout-v1' : reason === 'changed save' ? key + '|lm' : key;
      expect(takeInitialGeneration(target, beginDynamicRequest(), nextKey)).toBe(getCachedGeneration);
      await vi.advanceTimersByTimeAsync(200);
      expect(test).toHaveBeenCalledTimes(reason === 'instant submit' ? 0 : 1);
      const started = ['superseded', 'expired', 'daily', 'changed save'].includes(reason);
      expect(scan).toHaveBeenCalledTimes(Number(started));
      expect(world.cancel).toHaveBeenCalledTimes(Number(started));
      expect(localStorage.getItem('noitamap-unlocks')).toBeNull();
    } finally { vi.useRealTimers(); }
  });
