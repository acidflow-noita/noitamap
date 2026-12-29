// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../src/renderer_settings', () => ({ shouldUseBakedTerrain: () => false, isInstantTerrainEnabled: vi.fn(() => false) }));
vi.mock('../src/data_sources/daily_seed', () => ({ fetchDailySeed: vi.fn(), fetchPreviousDailySeed: vi.fn() }));
vi.mock('../src/data_sources/url', () => ({ parseURL: vi.fn(), updateURLWithSeed: vi.fn(), clearSeedParams: vi.fn() }));
vi.mock('../src/telescope/tile-cache', () => ({ getCachedGeneration: vi.fn(), cacheGeneration: vi.fn(), readAheadGeneration: vi.fn() }));
vi.mock('../src/telescope/telescope-cache-version', () => ({ ensureTelescopeCacheVersion: vi.fn(async () => {}) }));
vi.mock('../src/telescope/instant-terrain-backend', () => ({ preloadTerrainModules: vi.fn(), prewarmInstantTerrain: vi.fn(), primeTerrainRestore: vi.fn(), releaseInstantTerrainBackend: vi.fn() }));
vi.mock('../src/telescope/telescope-adapter', () => ({ generateDynamicMap: vi.fn(), initTelescope: vi.fn(), prewarmParallelWorlds: vi.fn(), releaseParallelWorlds: vi.fn() }));
vi.mock('../src/unlocks', () => ({ getUnlocksFromURL: vi.fn(), unlocksChanged: vi.fn(), UNLOCK_KEYS: [], getUrlUnlockKind: vi.fn() }));
vi.mock('../src/pillars-unlocks', () => ({ getPillarFlagsFromURL: vi.fn() }));
vi.mock('../src/unlocks-toggle', () => ({ beginAltSeed: vi.fn(), prewarmAlt: vi.fn(), resetAltCache: vi.fn() }));
vi.mock('../src/light-mode', () => ({ isLightMode: () => false }));
vi.mock('../src/telescope/telescope-osd-bridge', () => ({
  primeCachedPresentation: vi.fn(),
  renderGenerationResult: vi.fn(), clearDynamicOverlays: vi.fn(), cancelPendingDynamicTerrain: vi.fn(), getAllPOIsFlat: vi.fn(),
  hasDynamicOverlays: vi.fn(), ensurePersistentBiomeBackgrounds: vi.fn(),
  resetPersistentBiomeBackgrounds: vi.fn(), prefetchAllSceneBitmaps: vi.fn(), prepareInstantTerrainResources: vi.fn(), prewarmMapPresentation: vi.fn(),
}));
vi.mock('../src/telescope/baked-dzi-loader', () => ({ addBakedDZIsToOSD: vi.fn(), probeBakedDZIs: vi.fn(), isLocalBakeView: () => false }));
vi.mock('../src/telescope/perk-i18n', () => ({ perkNameKey: vi.fn() }));
vi.mock('../src/game-translations/translator', () => ({ gameTranslator: {} }));
import { clearDynamicMap, runDynamicMap } from '../src/dynamic-map';
import { beginAltSeed } from '../src/unlocks-toggle';
import { fetchDailySeed, fetchPreviousDailySeed } from '../src/data_sources/daily_seed';
import { updateURLWithSeed } from '../src/data_sources/url';
import { generateDynamicMap, initTelescope, prewarmParallelWorlds } from '../src/telescope/telescope-adapter';
import { isInstantTerrainEnabled } from '../src/renderer_settings';
import { ensureTelescopeCacheVersion } from '../src/telescope/telescope-cache-version';
import { preloadTerrainModules, prewarmInstantTerrain, primeTerrainRestore } from '../src/telescope/instant-terrain-backend';
import { cacheGeneration, getCachedGeneration, readAheadGeneration } from '../src/telescope/tile-cache';
import { primeCachedPresentation, cancelPendingDynamicTerrain, clearDynamicOverlays, hasDynamicOverlays, ensurePersistentBiomeBackgrounds, prefetchAllSceneBitmaps, prepareInstantTerrainResources, renderGenerationResult } from '../src/telescope/telescope-osd-bridge';

function pendingSeed() {
  let resolve!: (seed: number) => void;
  const promise = new Promise<number>(done => { resolve = done; });
  return { promise, resolve };
}

describe('dynamic map request invalidation before daily lookup', () => {
  beforeEach(() => { vi.clearAllMocks(); clearDynamicMap({}); });

  it('invalidates old POI interactions synchronously and cannot resume after the map was replaced', async () => {
    const daily = pendingSeed(), onMapReplacementStart = vi.fn(), onLoadingChange = vi.fn();
    vi.mocked(fetchDailySeed).mockReturnValueOnce(daily.promise);
    const pending = runDynamicMap(42, false, { viewer: {}, onMapReplacementStart, onLoadingChange });
    expect(beginAltSeed).toHaveBeenCalledWith(42, 'normal', 0, expect.objectContaining({ day: expect.any(Number) }));
    expect(vi.mocked(beginAltSeed).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(fetchDailySeed).mock.invocationCallOrder[0]);
    expect(onMapReplacementStart).toHaveBeenCalledOnce();
    expect(onLoadingChange).not.toHaveBeenCalled();
    clearDynamicMap({});
    daily.resolve(42);
    expect(await pending).toBeNull();
    expect(updateURLWithSeed).not.toHaveBeenCalled();
    expect(initTelescope).not.toHaveBeenCalled();
  });

  it('does not let a slower earlier seed lookup take over a newer seed request', async () => {
    const firstDaily = pendingSeed(), secondDaily = pendingSeed(), firstLoading = vi.fn();
    vi.mocked(fetchDailySeed).mockReturnValueOnce(firstDaily.promise).mockReturnValueOnce(secondDaily.promise);
    const first = runDynamicMap(42, false, { viewer: {}, onLoadingChange: firstLoading });
    const second = runDynamicMap(99, false, { viewer: {} });
    firstDaily.resolve(42);
    expect(await first).toBeNull();
    expect(firstLoading).not.toHaveBeenCalled();
    expect(updateURLWithSeed).not.toHaveBeenCalled();
    clearDynamicMap({});
    secondDaily.resolve(99);
    expect(await second).toBeNull();
  });
});

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

describe('independent live-map startup work', () => {
  const generated = { seed: 42, ngPlus: 0, isNGP: false, worldSize: 70, worldCenter: 35,
    tileLayers: [{}], biomeData: {}, poisByPW: {}, pixelScenesByPW: {}, eyes: [], parallelWorlds: [0] } as any;

  beforeEach(() => {
    vi.resetAllMocks();
    clearDynamicMap({});
    vi.stubGlobal('requestAnimationFrame', vi.fn());
    vi.mocked(ensureTelescopeCacheVersion).mockResolvedValue();
    vi.mocked(initTelescope).mockResolvedValue();
    vi.mocked(getCachedGeneration).mockResolvedValue(null);
    vi.mocked(cacheGeneration).mockResolvedValue();
    vi.mocked(generateDynamicMap).mockResolvedValue(generated);
    vi.mocked(prefetchAllSceneBitmaps).mockResolvedValue();
    vi.mocked(ensurePersistentBiomeBackgrounds).mockResolvedValue();
    vi.mocked(renderGenerationResult).mockResolvedValue();
    vi.mocked(prepareInstantTerrainResources).mockResolvedValue();
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])('starts the renderer after worker dispatch on a desktop miss (cancel=%s)', async cancel => {
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(fetchDailySeed).mockResolvedValue(100);
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('Worker', class { postMessage() {} terminate() {} addEventListener() {} });
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, maxTouchPoints: 0 });
    const artwork = barrier(), layout = barrier(), nextTask = barrier();
    vi.stubGlobal('scheduler', { yield: () => nextTask.promise });
    vi.mocked(initTelescope).mockImplementation(options => options?.presentationOnly ? artwork.promise : Promise.resolve());
    vi.mocked(generateDynamicMap).mockReturnValueOnce(layout.promise.then(() => generated));
    const viewer = {};
    const request = runDynamicMap(42, false, { viewer });
    try {
      await vi.waitFor(() => expect(generateDynamicMap).toHaveBeenCalledOnce());
      expect(prewarmInstantTerrain).not.toHaveBeenCalled();
      if (cancel) clearDynamicMap(viewer);
      nextTask.resolve();
      if (!cancel) await vi.waitFor(() => expect(prewarmInstantTerrain).toHaveBeenCalledOnce());
    } finally { artwork.resolve(); layout.resolve(); nextTask.resolve(); await request; }
    expect(prewarmInstantTerrain).toHaveBeenCalledTimes(cancel ? 0 : 1);
    if (cancel) expect(renderGenerationResult).not.toHaveBeenCalled();
  });

  it('queues a desktop seed lookup before the repaint and rejects a late cache hit', async () => {
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(fetchDailySeed).mockResolvedValue(100);
    const viewer = {};
    await runDynamicMap(42, false, { viewer });
    vi.stubGlobal('OffscreenCanvas', class {});
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('navigator', { hardwareConcurrency: 8, maxTouchPoints: 0 });
    vi.useFakeTimers();
    try {
      const pages = barrier();
      vi.mocked(getCachedGeneration).mockReturnValueOnce(pages.promise.then(() => ({ ...generated, seed: 43 })));
      const switching = runDynamicMap(43, false, { viewer });
      for (let i = 0; i < 20 && vi.mocked(getCachedGeneration).mock.calls.length < 2; ++i) await Promise.resolve();
      expect(getCachedGeneration).toHaveBeenCalledTimes(2);
      clearDynamicMap(viewer);
      pages.resolve();
      expect(await switching).toBeNull();
      expect(renderGenerationResult).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it('starts the first HD cache lookup without waiting for a timer and still respects cancellation', async () => {
    vi.useFakeTimers();
    try {
      const pages = barrier();
      vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
      vi.mocked(getCachedGeneration).mockReturnValueOnce(pages.promise.then(() => generated));
      const opening = runDynamicMap(42, true, { viewer: {} });
      for (let i = 0; i < 10 && !vi.mocked(getCachedGeneration).mock.calls.length; i++) await Promise.resolve();
      expect(getCachedGeneration).toHaveBeenCalledOnce();
      clearDynamicMap({});
      pages.resolve();
      expect(await opening).toBeNull();
      expect(renderGenerationResult).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('refreshes the same live seed and its marker identity only on a local seasonal boundary', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
      vi.mocked(hasDynamicOverlays).mockReturnValue(true);
      vi.mocked(fetchDailySeed).mockResolvedValue(100);
      vi.mocked(generateDynamicMap).mockImplementation(async ({ seed, calendar, skyStartedAt }) =>
        ({ ...generated, seed, calendar, skyStartedAt }));
      const viewer = {};
      vi.setSystemTime(new Date(2026, 11, 25, 12));
      const first = await runDynamicMap(195331, false, { viewer });
      vi.setSystemTime(new Date(2026, 11, 26, 23, 59));
      expect(await runDynamicMap(195331, false, { viewer })).toBe(first);
      vi.setSystemTime(new Date(2026, 11, 27));
      const next = await runDynamicMap(195331, false, { viewer });
      expect(next?.calendar).toMatchObject({ month: 12, day: 27 });
      expect(first?.worldCacheKey).toBeDefined();
      expect(next?.worldCacheKey).not.toBe(first?.worldCacheKey);
      const frames = vi.mocked(renderGenerationResult).mock.calls;
      expect(frames[0][5]).not.toBe(frames[1][5]);
      expect(next?.skyStartedAt).toBe(first?.skyStartedAt);
      expect(generateDynamicMap).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('nominates the last completed live identity only after its successor is usable, and drops it on Daily', async () => {
    vi.stubGlobal('requestIdleCallback', vi.fn());
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(fetchDailySeed).mockResolvedValue(100);
    vi.mocked(generateDynamicMap).mockImplementation(async ({ seed }) =>
      ({ ...generated, seed, skyStartedAt: seed + 10, parallelWorlds: [-1, 0, 1] }));
    const viewer = {}, release = vi.fn();
    vi.mocked(readAheadGeneration).mockReturnValue(release);
    await runDynamicMap(42, false, { viewer });
    expect(readAheadGeneration).not.toHaveBeenCalled();
    const gate = barrier();
    vi.mocked(cacheGeneration).mockReturnValueOnce(gate.promise);
    const switching = runDynamicMap(43, false, { viewer });
    await vi.waitFor(() => expect(renderGenerationResult).toHaveBeenCalledTimes(2));
    expect(readAheadGeneration).not.toHaveBeenCalled();
    gate.resolve();
    await switching;
    expect(readAheadGeneration).toHaveBeenCalledExactlyOnceWith({
      seed: 42, gameMode: 'normal', ngPlus: 0, skyStartedAt: 52, cacheKey: expect.stringContaining('42-all|p-'),
    }, expect.any(AbortSignal));
    await runDynamicMap(100, true, { viewer });
    expect(release).toHaveBeenCalledOnce();
    await runDynamicMap(44, false, { viewer });
    expect(readAheadGeneration).toHaveBeenCalledOnce();
  });

  it.each(['miss', 'live hit', 'baked-only hit'] as const)('only prefers persisted terrain for a usable generation cache hit: %s', async kind => {
    vi.mocked(getCachedGeneration).mockResolvedValue(kind === 'miss' ? null
      : kind === 'live hit' ? generated : { ...generated, tileLayers: [] });
    await runDynamicMap(42, true, { viewer: {} });
    expect(vi.mocked(renderGenerationResult).mock.calls[0][11]).toBe(kind === 'live hit');
    expect(generateDynamicMap).toHaveBeenCalledTimes(kind === 'live hit' ? 0 : 1);
  });

  it('stages search while drawing, publishes only when drawn and never blocks on storage', async () => {
    const paint = barrier(), disk = barrier(), stage = vi.fn(), commit = vi.fn();
    vi.mocked(renderGenerationResult).mockImplementation(async () => { await paint.promise; });
    vi.mocked(cacheGeneration).mockReturnValue(disk.promise);
    const request = runDynamicMap(42, true, { viewer: {}, onPreparePOIs: stage, onPOIsReady: commit });
    try {
      await vi.waitFor(() => expect(stage).toHaveBeenCalledOnce());
      expect(commit).not.toHaveBeenCalled();
      paint.resolve();
      await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce());
      expect(commit.mock.calls[0][0]).toBe(stage.mock.calls[0][0]);
      disk.resolve();
      expect(await request).toBe(generated);
    } finally { paint.resolve(); disk.resolve(); }
  });

  it('starts the side worlds on a cache miss while presentation assets are loading', async () => {
    const artwork = barrier();
    vi.mocked(initTelescope).mockImplementation(options => options?.presentationOnly ? artwork.promise : Promise.resolve());
    vi.mocked(getCachedGeneration).mockResolvedValue(null);
    const pending = runDynamicMap(42, true, { viewer: {} });
    await vi.waitFor(() => expect(prewarmParallelWorlds).toHaveBeenCalledOnce());
    expect(preloadTerrainModules).not.toHaveBeenCalled();
    expect(generateDynamicMap).not.toHaveBeenCalled();
    artwork.resolve();
    await pending;
    expect(generateDynamicMap).toHaveBeenCalledOnce();
  });

  it('starts the HD modules once a current cache miss is confirmed, without waiting for artwork or probing GL', async () => {
    const artwork = barrier(), pages = barrier();
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(initTelescope).mockImplementation(options => options?.presentationOnly ? artwork.promise : Promise.resolve());
    vi.mocked(getCachedGeneration).mockImplementation(() => pages.promise.then(() => null));
    const pending = runDynamicMap(42, true, { viewer: {} });
    try {
      await vi.waitFor(() => expect(getCachedGeneration).toHaveBeenCalledOnce());
      expect(preloadTerrainModules).not.toHaveBeenCalled();
      pages.resolve();
      await vi.waitFor(() => expect(preloadTerrainModules).toHaveBeenCalledOnce());
      expect(prewarmInstantTerrain).not.toHaveBeenCalled();
    } finally { pages.resolve(); artwork.resolve(); await pending; }
    expect(prewarmInstantTerrain).toHaveBeenCalledOnce();
    expect(preloadTerrainModules).toHaveBeenCalledOnce();
  });

  it('reopens a stored HD map without generating or preparing parallel worlds', async () => {
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(getCachedGeneration).mockResolvedValue(generated);
    await runDynamicMap(42, true, { viewer: {} });
    expect(initTelescope).toHaveBeenCalledOnce();
    expect(initTelescope).toHaveBeenCalledWith({ presentationOnly: true });
    expect(prewarmParallelWorlds).not.toHaveBeenCalled();
    expect(preloadTerrainModules).not.toHaveBeenCalled();
    expect(generateDynamicMap).not.toHaveBeenCalled();
  });

  it('starts only the matching header read, discarding it when the remaining pages fail', async () => {
    const header = barrier(), pages = barrier(), cancel = vi.fn(), cancelPresentation = vi.fn();
    vi.stubGlobal('navigator', { userAgent: 'Windows Firefox/163' });
    vi.stubGlobal('sessionStorage', { getItem: (key: string) =>
      key === 'noitamap-previous-terrain' ? JSON.stringify(['world', 8192, 42]) : null });
    vi.mocked(fetchDailySeed).mockResolvedValue(100);
    vi.mocked(primeCachedPresentation).mockReturnValueOnce(cancelPresentation);
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(primeTerrainRestore).mockReturnValueOnce(cancel);
    vi.mocked(getCachedGeneration).mockImplementationOnce(async (_, preview) => {
      await header.promise;
      preview?.({ seed: 42, ngPlus: 3 });
      preview?.({ seed: 42, ngPlus: 0, gameMode: 'nightmare' });
      preview?.({ seed: 12, ngPlus: 0 });
      preview?.({ seed: 42, ngPlus: 0, skyStartedAt: 123 });
      await pages.promise;
      return null;
    });
    const opening = runDynamicMap(42, false, { viewer: {} });
    await vi.waitFor(() => expect(getCachedGeneration).toHaveBeenCalledOnce());
    // Artwork is ready, but linking now would stall the saved camera.
    expect(prewarmInstantTerrain).not.toHaveBeenCalled();
    header.resolve();
    await vi.waitFor(() => expect(primeTerrainRestore).toHaveBeenCalledOnce());
    expect(prewarmInstantTerrain).toHaveBeenCalledOnce();
    expect(vi.mocked(prewarmInstantTerrain).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(primeTerrainRestore).mock.invocationCallOrder[0]);
    const [key, , signal] = vi.mocked(primeTerrainRestore).mock.calls[0];
    expect(primeCachedPresentation).toHaveBeenCalledExactlyOnceWith(expect.anything(), key, signal,
      expect.objectContaining({ seed: 42, ngPlus: 0, skyStartedAt: 123 }));
    expect(JSON.parse(vi.mocked(primeTerrainRestore).mock.calls[0][0]).at(-1)).toBe(123);
    expect(renderGenerationResult).not.toHaveBeenCalled();
    pages.resolve();
    await opening;
    expect(cancel).toHaveBeenCalledOnce();
    expect(cancelPresentation).toHaveBeenCalledOnce();
    expect(generateDynamicMap).toHaveBeenCalledOnce();
  });

  it('cancels a waiting scene prefetch before a new seed lookup finishes', async () => {
    const warming = barrier();
    vi.mocked(prefetchAllSceneBitmaps).mockReturnValueOnce(warming.promise);
    await runDynamicMap(42, false, { viewer: {} });
    const gate = vi.mocked(prefetchAllSceneBitmaps).mock.calls.at(-1)![1]!;
    const waiting = gate(); // The mocked frame scheduler never grants this.
    const lookup = pendingSeed();
    vi.mocked(fetchDailySeed).mockReturnValueOnce(lookup.promise);
    const replacement = runDynamicMap(99, false, { viewer: {} });
    await expect(waiting).resolves.toBe(false);
    clearDynamicMap({}); lookup.resolve(0); warming.resolve();
    await expect(replacement).resolves.toBeNull();
  });

  it('starts cache reads and generation without waiting for background artwork or previous daily', async () => {
    const assets = barrier(), background = barrier();
    vi.mocked(initTelescope).mockReturnValue(assets.promise);
    vi.mocked(ensurePersistentBiomeBackgrounds).mockReturnValue(background.promise);
    const pending = runDynamicMap(42, true, { viewer: {} });
    await vi.waitFor(() => expect(getCachedGeneration).toHaveBeenCalledOnce());
    expect(ensurePersistentBiomeBackgrounds).toHaveBeenCalledOnce();
    expect(generateDynamicMap).not.toHaveBeenCalled();
    expect(fetchDailySeed).not.toHaveBeenCalled();
    expect(fetchPreviousDailySeed).not.toHaveBeenCalled();
    assets.resolve();
    await vi.waitFor(() => expect(generateDynamicMap).toHaveBeenCalledOnce());
    expect(renderGenerationResult).not.toHaveBeenCalled();
    background.resolve();
    expect(await pending).toBe(generated);
    expect(renderGenerationResult).toHaveBeenCalledOnce();
  });

  it('validates cache revision before reading while asset initialization proceeds', async () => {
    const revision = barrier();
    vi.mocked(ensureTelescopeCacheVersion).mockReturnValue(revision.promise);
    const pending = runDynamicMap(42, true, { viewer: {} });
    await vi.waitFor(() => expect(initTelescope).toHaveBeenCalledOnce());
    expect(getCachedGeneration).not.toHaveBeenCalled();
    revision.resolve();
    expect(await pending).toBe(generated);
    expect(getCachedGeneration).toHaveBeenCalledOnce();
  });

  it('starts artwork during daily detection and avoids compiling a shader for an abandoned request', async () => {
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    const daily = pendingSeed();
    vi.mocked(fetchDailySeed).mockReturnValue(daily.promise);
    const pending = runDynamicMap(42, false, { viewer: {} });
    expect(initTelescope).toHaveBeenCalledOnce();
    expect(prewarmInstantTerrain).not.toHaveBeenCalled();
    clearDynamicMap({});
    daily.resolve(99);
    expect(await pending).toBeNull();
    expect(generateDynamicMap).not.toHaveBeenCalled();
    expect(prewarmInstantTerrain).not.toHaveBeenCalled();
  });

  it('does not attach late background artwork or render an obsolete seed', async () => {
    const background = barrier();
    vi.mocked(ensurePersistentBiomeBackgrounds).mockReturnValue(background.promise);
    const pending = runDynamicMap(42, true, { viewer: {} });
    await vi.waitFor(() => expect(generateDynamicMap).toHaveBeenCalledOnce());
    const isCurrent = vi.mocked(ensurePersistentBiomeBackgrounds).mock.calls[0][1]!;
    expect(isCurrent()).toBe(true);
    clearDynamicMap({});
    expect(isCurrent()).toBe(false);
    background.resolve();
    expect(await pending).toBeNull();
    expect(renderGenerationResult).not.toHaveBeenCalled();
  });

  it('prepares cached GPU resources while background artwork is still loading', async () => {
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(getCachedGeneration).mockResolvedValue(generated);
    const background = barrier();
    vi.mocked(ensurePersistentBiomeBackgrounds).mockReturnValue(background.promise);
    const pending = runDynamicMap(42, true, { viewer: {} });
    await vi.waitFor(() => expect(prepareInstantTerrainResources).toHaveBeenCalledOnce());
    expect(prepareInstantTerrainResources).toHaveBeenCalledWith(generated, expect.any(Function));
    expect(generateDynamicMap).not.toHaveBeenCalled();
    expect(renderGenerationResult).not.toHaveBeenCalled();
    background.resolve();
    expect(await pending).toBe(generated);
  });

  it('does not let a superseded request change the newer map loading state', async () => {
    const background = barrier(), loading = vi.fn();
    vi.mocked(ensurePersistentBiomeBackgrounds).mockReturnValueOnce(background.promise);
    vi.mocked(generateDynamicMap).mockImplementation(async opts => ({ ...generated, seed: opts.seed }));
    const first = runDynamicMap(42, true, { viewer: {}, onLoadingChange: loading });
    await vi.waitFor(() => expect(generateDynamicMap).toHaveBeenCalledOnce());
    expect(await runDynamicMap(43, true, { viewer: {}, onLoadingChange: loading })).toMatchObject({ seed: 43 });
    expect(loading.mock.calls).toEqual([[true], [true], [false]]);
    background.resolve();
    expect(await first).toBeNull();
    expect(loading.mock.calls).toEqual([[true], [true], [false]]);
  });

  it('removes the outgoing seed immediately and keeps its shared background before starting replacement work', async () => {
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(getCachedGeneration).mockResolvedValue(generated);
    vi.mocked(hasDynamicOverlays).mockReturnValue(true);
    expect(await runDynamicMap(42, true, { viewer: {} })).toBe(generated);
    vi.mocked(cancelPendingDynamicTerrain).mockClear();
    vi.mocked(clearDynamicOverlays).mockClear();
    vi.mocked(prepareInstantTerrainResources).mockClear();
    vi.mocked(renderGenerationResult).mockClear();

    // Re-selecting the actual current map must leave its cooker alive.
    expect(await runDynamicMap(42, true, { viewer: {} })).toBe(generated);
    expect(cancelPendingDynamicTerrain).not.toHaveBeenCalled();
    expect(clearDynamicOverlays).not.toHaveBeenCalled();
    const assets = barrier(), replacement = { ...generated, seed: 43 };
    vi.mocked(initTelescope).mockReturnValue(assets.promise);
    vi.mocked(getCachedGeneration).mockResolvedValue(replacement);
    const next = runDynamicMap(43, true, { viewer: {} });
    expect(clearDynamicOverlays).toHaveBeenCalledExactlyOnceWith({}, true);
    expect(prepareInstantTerrainResources).not.toHaveBeenCalled();
    expect(renderGenerationResult).not.toHaveBeenCalled();
    assets.resolve();
    expect(await next).toBe(replacement);
    expect(clearDynamicOverlays).toHaveBeenCalledOnce();
    expect(prepareInstantTerrainResources).toHaveBeenCalledWith(replacement, expect.any(Function));
    expect(vi.mocked(clearDynamicOverlays).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(prepareInstantTerrainResources).mock.invocationCallOrder[0]);
  });
});
