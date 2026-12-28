// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';

vi.mock('../src/renderer_settings', () => ({ shouldUseBakedTerrain: vi.fn(() => true), isInstantTerrainEnabled: vi.fn(() => false) }));
vi.mock('../src/data_sources/daily_seed', () => ({ fetchDailySeed: vi.fn(), fetchPreviousDailySeed: vi.fn() }));
vi.mock('../src/data_sources/overlays', () => ({ isValidOverlayKey: () => false }));
vi.mock('../src/telescope/tile-cache', () => ({ getCachedGeneration: vi.fn(), cacheGeneration: vi.fn() }));
vi.mock('../src/telescope/telescope-cache-version', () => ({ ensureTelescopeCacheVersion: vi.fn(async () => {}) }));
vi.mock('../src/telescope/instant-terrain-backend', () => ({ preloadTerrainModules: vi.fn(), prewarmInstantTerrain: vi.fn(), primeTerrainRestore: vi.fn(), releaseInstantTerrainBackend: vi.fn(), usesDirectTerrainGPU: () => true }));
vi.mock('../src/telescope/telescope-adapter', () => ({ generateDynamicMap: vi.fn(), initTelescope: vi.fn(), prewarmParallelWorlds: vi.fn(), releaseParallelWorlds: vi.fn() }));
vi.mock('../src/unlocks', () => ({ getUnlocksFromURL: vi.fn<() => string[] | null>(() => null), unlocksChanged: vi.fn(), UNLOCK_KEYS: [], getUrlUnlockKind: vi.fn() }));
vi.mock('../src/pillars-unlocks', () => ({ getPillarFlagsFromURL: vi.fn() }));
vi.mock('../src/unlocks-toggle', () => ({ beginAltSeed: vi.fn(), prewarmAlt: vi.fn(), resetAltCache: vi.fn() }));
vi.mock('../src/light-mode', () => ({ isLightMode: () => false }));
vi.mock('../src/telescope/telescope-osd-bridge', () => ({
  primeCachedPresentation: vi.fn(),
  renderGenerationResult: vi.fn(), clearDynamicOverlays: vi.fn(), cancelPendingDynamicTerrain: vi.fn(), getAllPOIsFlat: vi.fn(),
  hasDynamicOverlays: vi.fn(), ensurePersistentBiomeBackgrounds: vi.fn(),
  resetPersistentBiomeBackgrounds: vi.fn(), prefetchAllSceneBitmaps: vi.fn(), prepareInstantTerrainResources: vi.fn(), prewarmMapPresentation: vi.fn(),
}));
vi.mock('../src/telescope/baked-dzi-loader', async importOriginal => ({
  originFor: (await importOriginal<typeof import('../src/telescope/baked-dzi-loader')>()).originFor,
  addBakedDZIsToOSD: vi.fn(), probeBakedDZIs: vi.fn(), isLocalBakeView: () => false,
}));
vi.mock('../src/telescope/baked-generation', () => ({ fetchBakedGeneration: vi.fn() }));
vi.mock('../src/telescope/perk-i18n', () => ({ perkNameKey: vi.fn() }));
vi.mock('../src/game-translations/translator', () => ({ gameTranslator: {} }));

import { fetchDailySeed, fetchPreviousDailySeed } from '../src/data_sources/daily_seed';
import { isDynamicMap, NG_PLUS_MAP } from "../src/data_sources/tile_data";
import { parseURL, reorderParams, updateURLWithSeed } from '../src/data_sources/url';
import { shouldUseBakedTerrain, isInstantTerrainEnabled } from '../src/renderer_settings';
import { initTelescope, generateDynamicMap, prewarmParallelWorlds } from '../src/telescope/telescope-adapter';
import { prewarmInstantTerrain } from '../src/telescope/instant-terrain-backend';
import { prewarmAlt } from '../src/unlocks-toggle';
import { getUnlocksFromURL, getUrlUnlockKind } from '../src/unlocks';
import { getPillarFlagsFromURL } from '../src/pillars-unlocks';
import { probeBakedDZIs } from '../src/telescope/baked-dzi-loader';
import { addBakedDZIsToOSD } from '../src/telescope/baked-dzi-loader';
import { fetchBakedGeneration } from '../src/telescope/baked-generation';
import { cacheGeneration, getCachedGeneration } from '../src/telescope/tile-cache';
import { renderGenerationResult, prefetchAllSceneBitmaps, hasDynamicOverlays, prepareInstantTerrainResources, getAllPOIsFlat, cancelPendingDynamicTerrain, clearDynamicOverlays, prewarmMapPresentation } from '../src/telescope/telescope-osd-bridge';

const today = 1216316599, previous = 1344443116;
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks();
  history.replaceState(null, '', '/?m=dy');
  vi.mocked(fetchDailySeed).mockResolvedValue(today);
  vi.mocked(fetchPreviousDailySeed).mockResolvedValue(previous);
  vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
  vi.mocked(isInstantTerrainEnabled).mockReturnValue(false);
  vi.mocked(getUnlocksFromURL).mockReturnValue(null);
  vi.mocked(getUrlUnlockKind).mockReturnValue(null);
  vi.mocked(getPillarFlagsFromURL).mockReturnValue(null);
});

describe('URL seed request ownership', () => {
  it('requires a fresh published Daily for a floating drawing and does not invent a fallback seed', async () => {
    history.replaceState(null, '', '/?m=dy&ds=1');
    const { resolveSeed } = await import('../src/dynamic-map');
    expect(await resolveSeed(() => true, true)).toEqual({ seed: today, isDaily: true });
    expect(fetchDailySeed).toHaveBeenLastCalledWith(true);
    history.replaceState(null, '', '/?m=dy&ds=1');
    vi.mocked(fetchDailySeed).mockRejectedValueOnce(new Error('offline'));
    await expect(resolveSeed(() => true, true)).rejects.toThrow('offline');
    expect(new URL(location.href).searchParams.has('se')).toBe(false);
  }, 30_000);
  function deferred<T>() {
    let resolve!: (value: T) => void, reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
  }
  function livePipeline() {
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(false);
    vi.mocked(initTelescope).mockResolvedValue();
    vi.mocked(getCachedGeneration).mockResolvedValue(null);
    vi.mocked(cacheGeneration).mockResolvedValue();
    vi.mocked(generateDynamicMap).mockImplementation(async ({ seed, ngPlus = 0, gameMode = 'normal' }) => ({ seed, ngPlus, gameMode,
      isNGP: ngPlus > 0, worldSize: ngPlus ? 64 : 70, worldCenter: ngPlus ? 32 : 35, tileLayers: [{}], biomeData: {},
      poisByPW: {}, pixelScenesByPW: {}, parallelWorlds: [0] } as any));
    vi.mocked(renderGenerationResult).mockResolvedValue();
    vi.mocked(prefetchAllSceneBitmaps).mockResolvedValue();
    vi.mocked(getAllPOIsFlat).mockReturnValue([]);
    vi.mocked(hasDynamicOverlays).mockReturnValue(false);
    return vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
  }

  it('starts sky alongside live terrain and never reinstates a superseded seed', async () => {
    const viewer = {}, frame = livePipeline();
    const sky = vi.spyOn(await import('../src/sky/layer'), 'showSeededSky').mockImplementation(() => {});
    const pipeline = await import('../src/dynamic-map');
    const presenting = deferred<void>(), resume = deferred<void>();
    vi.mocked(renderGenerationResult).mockImplementationOnce(async () => {
      presenting.resolve();
      await resume.promise;
    });
    try {
      const first = pipeline.runDynamicMap(91, false, { viewer });
      await presenting.promise;
      expect(sky).toHaveBeenCalledExactlyOnceWith(viewer, 91, 0, expect.any(Number), undefined, 'regular');
      await pipeline.runDynamicMap(92, false, { viewer });
      expect(sky).toHaveBeenLastCalledWith(viewer, 92, 0, expect.any(Number), undefined, 'regular');
      resume.resolve();
      expect(await first).toBeNull();
      expect(sky).toHaveBeenCalledTimes(2);
    } finally { resume.resolve(); pipeline.clearDynamicMap(viewer); sky.mockRestore(); frame.mockRestore(); }
  });

  it.each([
    [today, 1, 'ng-plus-daily'], [previous, 1, 'ng-plus-previous-daily'],
    [today, 2, null], [91, 1, null], [91, 28, null],
  ] as const)('generates NG+ seed %i level %i when unpublished or custom', async (seed, level, slot) => {
    history.replaceState(null, '', `/?m=dngp&se=${seed}&ng=${level}`);
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map');
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: false, reason: 'no publication', unpublishedNGPlus: true });
    try {
      const route = parseURL();
      expect(route).toMatchObject({ map: NG_PLUS_MAP, seed, ngPlus: level });
      const result = await pipeline.runDynamicMapFromURL({ viewer: {}, ngPlus: route.ngPlus });
      expect(result).toMatchObject({ seed, ngPlus: level, isNGP: true, worldSize: 64 });
      expect(generateDynamicMap).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ seed, gameMode: 'normal', ngPlus: level }));
      expect(getCachedGeneration).toHaveBeenCalledWith(expect.stringContaining(`|ng-plus-${level}`), undefined, expect.any(String));
      if (slot) expect(probeBakedDZIs).toHaveBeenCalledExactlyOnceWith(slot, seed, undefined, expect.any(Function));
      else expect(probeBakedDZIs).not.toHaveBeenCalled();
    } finally { pipeline.clearDynamicMap({}); frame.mockRestore(); }
  });

  it.each([today, previous])('keeps published NG+1 terrain when POIs are unavailable for seed %i', async seed => {
    history.replaceState(null, '', `/?m=dngp&se=${seed}&ds=1`);
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map');
    const sky = vi.spyOn(await import('../src/sky/layer'), 'showSeededSky').mockImplementation(() => {});
    const slot = seed === today ? 'ng-plus-daily' : 'ng-plus-previous-daily';
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix: slot, renderId: 'ng1', placements: [],
      decorationsBaked: true, fullPixelsBaked: true });
    vi.mocked(fetchBakedGeneration).mockResolvedValue(null);
    try {
      await pipeline.runDynamicMapFromURL({ viewer: {}, ngPlus: parseURL().ngPlus });
      expect(probeBakedDZIs).toHaveBeenCalledExactlyOnceWith(slot, seed, undefined, expect.any(Function));
      expect(fetchBakedGeneration).toHaveBeenCalledWith(slot, ['left', 'middle', 'right'], seed, 'ng1',
        expect.objectContaining({ includesCaptureEdges: true, signal: expect.any(AbortSignal) }));
      expect(addBakedDZIsToOSD).toHaveBeenCalledOnce();
      expect(sky).toHaveBeenCalledWith(expect.any(Object), seed, 1, expect.any(Number), undefined, 'ng-plus');
      expect(generateDynamicMap).not.toHaveBeenCalled();
    } finally { pipeline.clearDynamicMap({}); sky.mockRestore(); frame.mockRestore(); }
  });

  it.each([
    ['nightmare', 786433191, 0, false],
    ['normal', previous, 1, true],
    ['normal', previous, 0, true],
  ] as const)('regenerates incompatible %s tiles at seed %i, NG+%i with the original sky', async (gameMode, seed, ngPlus, daily) => {
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map');
    const skyStartedAt = Date.UTC(2026, 11, 12, 0, 3);
    const sky = vi.spyOn(await import('../src/sky/layer'), 'showSeededSky').mockImplementation(() => {});
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: false, incompatiblePlacements: true, reason: 'old', skyStartedAt });
    try {
      const output = await pipeline.runDynamicMap(seed, daily, { gameMode, ngPlus, viewer: {} });
      expect(output).toMatchObject({ seed, ngPlus, tileLayers: [{}] });
      expect(probeBakedDZIs).toHaveBeenCalledOnce();
      expect(addBakedDZIsToOSD).not.toHaveBeenCalled();
      expect(fetchBakedGeneration).not.toHaveBeenCalled();
      expect(generateDynamicMap).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        seed, ngPlus, gameMode, dailySeed: daily, skyStartedAt, unlocks: null,
      }));
      expect(sky).toHaveBeenCalledWith(expect.any(Object), seed, ngPlus, skyStartedAt, undefined, expect.any(String));
      expect(vi.mocked(renderGenerationResult).mock.calls[0].slice(6, 8)).toEqual([null, false]);
    } finally { pipeline.clearDynamicMap({}); sky.mockRestore(); frame.mockRestore(); }
  });

  it.each([true, false])('keeps the fixed Nightmare tiles even when published POIs are missing (hit=%s)', async hit => {
    history.replaceState(null, '', '/?m=dn');
    const frame = livePipeline(), seed = 786433191;
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    // Returning players can have a saved unlock profile on a plain map URL.
    vi.mocked(getUnlocksFromURL).mockReturnValue([]);
    const osd = { addOnceHandler: vi.fn(), world: { removeItem: vi.fn() } } as any;
    const baked = { seed, gameMode: 'nightmare', tileLayers: [], poisByPW: {}, pixelScenesByPW: {}, parallelWorlds: [0,-1,1] } as any;
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix: 'nightmare', renderId: 'revision', placements: [],
      decorationsBaked: true, fullPixelsBaked: true });
    vi.mocked(fetchBakedGeneration).mockResolvedValue(hit ? baked : null);
    const pipeline = await import('../src/dynamic-map');
    const sky = vi.spyOn(await import('../src/sky/layer'), 'showSeededSky').mockImplementation(() => {});
    try {
      await pipeline.runDynamicMapFromURL({ viewer: osd, gameMode: 'nightmare' });
      expect(sky).toHaveBeenCalledWith(expect.any(Object), seed, 0, expect.any(Number), undefined, 'nightmare');
      expect(parseURL()).toMatchObject({ map: 'nightmare-dynamic-main-branch', seed });
      expect(parseURL().dailySeed).toBeUndefined();
      expect(probeBakedDZIs).toHaveBeenCalledExactlyOnceWith('nightmare', seed, undefined, expect.any(Function));
      expect(fetchBakedGeneration).toHaveBeenCalledWith('nightmare', ['left', 'middle', 'right'], seed, 'revision',
        expect.objectContaining({ includesCaptureEdges: false, signal: expect.any(AbortSignal) }));
      expect(fetchDailySeed).not.toHaveBeenCalled();
      expect(fetchPreviousDailySeed).not.toHaveBeenCalled();
      expect(addBakedDZIsToOSD).toHaveBeenCalledOnce();
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(initTelescope).not.toHaveBeenCalled();
    } finally { pipeline.clearDynamicMap(osd); sky.mockRestore(); frame.mockRestore(); }
  });

  it.each([
    { mode: 'normal' as const, seed: today, x: -33797, crystalX: -33560 },
    { mode: 'nightmare' as const, seed: 786433191, x: -30725, crystalX: -30488 },
  ])('keeps the published $mode tiles when zooming across a legacy crystal', async ({ mode, seed, x, crystalX }) => {
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map');
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    const daily = mode === 'normal', prefix = daily ? 'daily' : 'nightmare';
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix, renderId: 'old', includesNightmareEdges: true,
      placements: [], decorationsBaked: true, fullPixelsBaked: true, sceneBasedTempleCrystals: false });
    vi.mocked(fetchBakedGeneration).mockResolvedValue({ seed, gameMode: mode, tileLayers: [], poisByPW: {}, pixelScenesByPW: {},
      parallelWorlds: [-1,0,1], bakedTempleCrystalChanges: [{ x: crystalX, y: 13226 }] } as any);
    let bounds = { x: -53760, y: -31744, width: 107520, height: 73728 };
    const osd = { world: { removeItem: vi.fn() }, addHandler: vi.fn(), removeHandler: vi.fn(),
      viewport: { getBounds: () => bounds, getContainerSize: () => ({ x: 1200, y: 800 }) } };
    try {
      await pipeline.runDynamicMap(seed, daily, { viewer: osd, gameMode: mode });
      bounds = { x: x - 440, y: 13159 - 280, width: 880, height: 560 };
      for (const [event, handler] of osd.addHandler.mock.calls) if (event === 'viewport-change') handler();
      await Promise.resolve();
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(initTelescope).not.toHaveBeenCalled();
      expect(probeBakedDZIs).toHaveBeenCalledOnce();
    } finally { pipeline.clearDynamicMap(osd); frame.mockRestore(); }
  });

  it('attaches the legacy Daily pyramid on first paint at the reported west-world URL', async () => {
    history.replaceState(null, '', '/?m=dy&se=' + today + '&ds=1&x=-33797&y=13162&z=973');
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix: 'daily', placements: [],
      decorationsBaked: true, fullPixelsBaked: true, sceneBasedTempleCrystals: false });
    const osd = { addOnceHandler: vi.fn(), viewport: { getBounds: () => ({x:-34220, y:12860, width:850, height:600}),
      getContainerSize: () => ({x:1200, y:800}) } } as any;
    const { startInitialDaily } = await import('../src/initial-daily');
    const opening = startInitialDaily(parseURL(), Promise.resolve({ osd, map: 'dynamic-main-branch' }))!;
    expect(await opening.tiles).toMatchObject({ baked: true });
    expect(addBakedDZIsToOSD).toHaveBeenCalledOnce();
  });

  it('keeps the published Daily on the red-portal URL with a saved mod profile and stale metadata', async () => {
    const frame = livePipeline(), seed = 499625176;
    history.replaceState(null, '', '/?x=-2029&y=12815&z=1184&m=dy&se=499625176&ds=1');
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    vi.mocked(fetchDailySeed).mockResolvedValue(seed);
    vi.mocked(getUnlocksFromURL).mockReturnValue([]);
    const baked = { seed, tileLayers: [], poisByPW: {}, pixelScenesByPW: {} } as any;
    vi.mocked(fetchBakedGeneration).mockResolvedValueOnce(null).mockResolvedValueOnce(baked);
    const ready = { baked: true, prefix: 'daily', renderId: 'published', placements: [],
      decorationsBaked: true, fullPixelsBaked: true } as const;
    const { startInitialDaily } = await import('../src/initial-daily');
    vi.mocked(probeBakedDZIs).mockResolvedValueOnce({ baked: false, reason: 'stale parser manifest' })
      .mockResolvedValueOnce({ ...ready, placements: [] });
    const viewer = { addOnceHandler: vi.fn(), world: { removeItem: vi.fn() } } as any;
    const initial = startInitialDaily(parseURL(), Promise.resolve({ osd: viewer, map: 'dynamic-main-branch' }))!;
    const pipeline = await import('../src/dynamic-map');
    try {
      expect(await pipeline.runDynamicMapFromURL({ viewer }, false, initial)).toBe(baked);
      expect(addBakedDZIsToOSD).toHaveBeenCalledOnce();
      expect(fetchBakedGeneration).toHaveBeenLastCalledWith('daily', ['left', 'middle', 'right'], seed, 'published',
        expect.objectContaining({ signal: expect.any(AbortSignal) }));
      expect(initTelescope).not.toHaveBeenCalled();
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(prewarmParallelWorlds).not.toHaveBeenCalled();
    } finally { pipeline.clearDynamicMap(viewer); frame.mockRestore(); }
  });

  it.each([
    { name: 'matching metadata', manifest: 'current', first: 'current', expected: 'initial' },
    { name: 'stale same-seed metadata', manifest: 'current', first: 'old', retry: 'current', expected: 'retry' },
    { name: 'one stale parallel world', manifest: 'current', first: 'current', west: 'old', retry: 'current', expected: 'retry' },
    { name: 'an independent middle-world publication', manifest: 'current', middleManifest: 'new', first: 'current', expected: 'retry' },
    { name: 'a stale revision-keyed reply', manifest: 'current', first: 'old', retry: 'old', expected: 'none' },
    { name: 'metadata without render IDs', manifest: 'current', first: undefined, expected: 'initial' },
    { name: 'a manifest without a render ID', manifest: undefined, first: 'old', expected: 'initial' },
  ])('selects the Daily generation for $name', async ({ manifest, middleManifest, first, west, retry, expected }) => {
    const frame = livePipeline(), viewer = {};
    const prefix = west ? 'previous-daily' : 'daily', seed = west ? previous : today;
    const sky = vi.spyOn(await import('../src/sky/layer'), 'showSeededSky').mockImplementation(() => {});
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    const worldRenderIds = middleManifest ? { left: manifest, middle: middleManifest, right: manifest } : undefined;
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix, renderId: worldRenderIds ? undefined : manifest, worldRenderIds, placements: [],
      decorationsBaked: true, fullPixelsBaked: true });
    const real = await vi.importActual<typeof import('../src/telescope/baked-generation')>('../src/telescope/baked-generation');
    vi.mocked(fetchBakedGeneration).mockImplementation(real.fetchBakedGeneration);
    const cachedTime = Date.UTC(2026, 11, 1, 6), publishedTime = Date.UTC(2026, 11, 1, 7);
    // The atlas loads alongside publication metadata. Only the three
    // world URLs and their retries belong to the generation fixture.
    const atlas = vi.spyOn(await import('../src/telescope/poi-spatial-index'), 'loadMarkerAtlas').mockResolvedValue({});
    const requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = new URL(String(input)), revision = url.searchParams.get('v'), initial = revision === String(seed);
      const world = ['left', 'middle', 'right'].indexOf(url.hostname.slice(prefix.length + 1).split('.')[0]) - 1;
      return Response.json({ version: 1, seed, ngPlus: 0, isNGP: false, worldSize: 1, worldCenter: 0,
        biomeDataW: 1, biomeDataH: 1, biomeDataPixels: 'AAAAAA==', parallelWorlds: [world], poisByPW: {}, pixelScenesByPW: {},
        skyStartedAt: initial ? cachedTime : publishedTime, renderId: initial ? (world === -1 ? west ?? first : first) : retry ?? revision });
    });
    const pipeline = await import('../src/dynamic-map');
    try {
      const result = await pipeline.runDynamicMap(seed, true, { viewer });
      expect(atlas).toHaveBeenCalledOnce();
      const versions = requests.mock.calls.map(([input]) => new URL(String(input)).searchParams.get('v'));
      const published = worldRenderIds ? Object.values(worldRenderIds) : Array(3).fill(manifest);
      expect(versions).toEqual([...Array(3).fill(String(seed)), ...(expected === 'initial' ? [] : published)]);
      if (expected === 'none') {
        expect(result).toBeNull();
        expect(cacheGeneration).not.toHaveBeenCalled();
      } else {
        const expectedTime = expected === 'initial' ? cachedTime : publishedTime;
        expect(result?.skyStartedAt).toBe(expectedTime);
        expect(sky).toHaveBeenCalledWith(viewer, seed, 0, expectedTime, undefined, 'regular');
      }
      expect(addBakedDZIsToOSD).toHaveBeenCalledOnce();
      expect(generateDynamicMap).not.toHaveBeenCalled();
    } finally {
      pipeline.clearDynamicMap(viewer);
      requests.mockRestore();
      atlas.mockRestore();
      vi.mocked(fetchBakedGeneration).mockReset();
      sky.mockRestore();
      frame.mockRestore();
    }
  });

  it.each([true, false])('shows only the resolved sky clock on a seed-only Daily link (manifest clock %s)', async hasClock => {
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map'), viewer = {};
    const sky = vi.spyOn(await import('../src/sky/layer'), 'showSeededSky').mockImplementation(() => {});
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    const published = Date.UTC(2026, 11, 1, 7), fromGeneration = Date.UTC(2026, 11, 1, 5);
    const clock = hasClock ? { skyStartedAt: published } : {};
    vi.mocked(probeBakedDZIs).mockImplementationOnce(async (_prefix, _seed, _signal, onSky) => {
      onSky?.(today, clock, '2026-12-01T11:00:00Z');
      return { baked: true, prefix: 'daily', renderId: 'test', placements: [],
        decorationsBaked: true, fullPixelsBaked: true, ...clock };
    });
    vi.mocked(fetchBakedGeneration).mockResolvedValueOnce({ seed: today, tileLayers: [], poisByPW: {}, pixelScenesByPW: {},
      skyStartedAt: fromGeneration } as any);
    try {
      await pipeline.runDynamicMap(today, false, { viewer });
      expect(new Set(sky.mock.calls.map(call => call[3]))).toEqual(new Set([hasClock ? published : fromGeneration]));
    } finally { pipeline.clearDynamicMap(viewer); sky.mockRestore(); frame.mockRestore(); }
  });

  it.each([false, true])('keeps a deep link on baked Daily pixels with current or legacy crystal artwork (%s)', async current => {
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map');
    const sky = vi.spyOn(await import('../src/sky/layer'), 'showSeededSky').mockImplementation(() => {});
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix: 'daily', renderId: 'test', placements: [],
      decorationsBaked: true, fullPixelsBaked: true, sceneBasedTempleCrystals: current });
    vi.mocked(fetchBakedGeneration).mockResolvedValue({ seed: today, tileLayers: [], poisByPW: {}, pixelScenesByPW: {},
      bakedTempleCrystalChanges: [{ x: -33560, y: 13226 }] } as any);
    const viewer = { viewport: { getBounds: () => ({ x:-34200, y:12800, width:880, height:560 }),
      getContainerSize: () => ({ x:1200, y:800 }) }, world: {} };
    try {
      await pipeline.runDynamicMap(today, true, { viewer });
      expect(sky).toHaveBeenCalledExactlyOnceWith(viewer, today, 0, expect.any(Number), undefined, 'regular');
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(vi.mocked(renderGenerationResult).mock.calls.at(-1)![6]).toEqual([]);
    } finally { pipeline.clearDynamicMap(viewer); sky.mockRestore(); frame.mockRestore(); }
  });

  it('keeps a completed narrow Nightmare bake when visiting its outer edge', async () => {
    const frame = livePipeline(), seed = 786433191, center = { x: 0, y: 0 };
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    const osd = { viewport: { getCenter: () => center }, world: { removeItem: vi.fn() },
      addHandler: vi.fn(), removeHandler: vi.fn() };
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix: 'nightmare', renderId: 'previous', includesNightmareEdges: false,
      placements: [], decorationsBaked: true, fullPixelsBaked: true });
    vi.mocked(fetchBakedGeneration).mockResolvedValue({ seed, gameMode: 'nightmare', tileLayers: [], poisByPW: {}, pixelScenesByPW: {} } as any);
    const pipeline = await import('../src/dynamic-map');
    try {
      await pipeline.runDynamicMap(seed, false, { gameMode: 'nightmare', viewer: osd });
      expect(generateDynamicMap).not.toHaveBeenCalled();
      center.x = -100 * 512;
      for (const [event, handler] of osd.addHandler.mock.calls) if (event === 'viewport-change') handler();
      await Promise.resolve();
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(probeBakedDZIs).toHaveBeenCalledOnce();
    } finally { pipeline.clearDynamicMap(osd); frame.mockRestore(); }
  });

  it('generates a custom Nightmare seed locally and isolates it from the same Regular seed', async () => {
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map');
    try {
      await pipeline.runDynamicMap(today, false, { viewer: {}, gameMode: 'normal' });
      const normal = vi.mocked(getCachedGeneration).mock.calls.at(-1)![0];
      vi.clearAllMocks();
      vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
      await pipeline.runDynamicMap(today, false, { viewer: {}, gameMode: 'nightmare' });
      expect(generateDynamicMap).toHaveBeenCalledWith(expect.objectContaining({ seed: today, gameMode: 'nightmare', dailySeed: false }));
      expect(getCachedGeneration).toHaveBeenCalledWith(expect.stringContaining('|nightmare'), undefined, expect.any(String));
      expect(vi.mocked(getCachedGeneration).mock.calls.at(-1)![0]).not.toBe(normal);
      expect(probeBakedDZIs).not.toHaveBeenCalled();
      expect(fetchDailySeed).not.toHaveBeenCalled();
    } finally { pipeline.clearDynamicMap({}); frame.mockRestore(); }
  });

  it.each([true, false])('hands the initial Daily probe to the pipeline once (baked=%s)', async hit => {
    history.replaceState(null, '', '/');
    const frame = livePipeline();
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    const osd = { addOnceHandler: vi.fn(), world: { removeItem: vi.fn() } } as any;
    const placements = [{ pw: 0, x: 0, y: 0, width: 100, bust: String(today), dziUrl: '/map.dzi' }];
    const baked = { seed: today, worldSize: 70, worldCenter: 35, parallelWorlds: [0],
      tileLayers: [], poisByPW: {}, pixelScenesByPW: {} } as any;
    vi.mocked(fetchBakedGeneration).mockResolvedValue(hit ? baked : null);
    vi.mocked(probeBakedDZIs).mockResolvedValue(hit
      ? { baked: true, prefix: 'daily', placements, decorationsBaked: true, fullPixelsBaked: true }
      : { baked: false, reason: 'one world is missing' });
    const { startInitialDaily } = await import('../src/initial-daily');
    const pipeline = await import('../src/dynamic-map');
    try {
      const initial = startInitialDaily(parseURL(), Promise.resolve({ osd, map: 'dynamic-main-branch' }))!;
      await initial.tiles;
      expect(addBakedDZIsToOSD).toHaveBeenCalledTimes(hit ? 1 : 0);
      expect(renderGenerationResult).not.toHaveBeenCalled();
      const result = await pipeline.runDynamicMapFromURL({ viewer: osd }, false, initial);
      expect(result).toMatchObject({ seed: today });
      expect(fetchDailySeed).toHaveBeenCalledOnce();
      expect(fetchPreviousDailySeed).not.toHaveBeenCalled();
      expect(probeBakedDZIs).toHaveBeenCalledTimes(hit ? 1 : 2);
      expect(addBakedDZIsToOSD).toHaveBeenCalledTimes(hit ? 1 : 0);
      expect(generateDynamicMap).toHaveBeenCalledTimes(hit ? 0 : 1);
      if (hit) expect(vi.mocked(renderGenerationResult).mock.calls[0].slice(6, 8)).toEqual([placements, true]);
      else expect(vi.mocked(renderGenerationResult).mock.calls[0].slice(6, 8)).toEqual([null, false]);
    } finally { pipeline.clearDynamicMap(osd); frame.mockRestore(); }
  });

  it.each(['manifest', 'identity'])('renders the shared Regular Daily seed when its %s cannot be read', async failure => {
    const shared = '/?x=95&y=-96&z=1050&m=dy&se=1042209067&ds=1';
    history.replaceState(null, '', shared);
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map');
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    vi.mocked(fetchDailySeed).mockResolvedValue(1762272578);
    vi.mocked(fetchPreviousDailySeed).mockResolvedValue(failure === 'identity' ? null : 1042209067);
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: false, reason: 'west manifest unavailable' });
    vi.mocked(fetchBakedGeneration).mockResolvedValue(null);
    try {
      const result = await pipeline.runDynamicMapFromURL({ viewer: {} });
      expect(result).toMatchObject({ seed: 1042209067, tileLayers: [{}] });
      expect(generateDynamicMap).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        seed: 1042209067, dailySeed: true, gameMode: 'normal', unlocks: null,
      }));
      expect(probeBakedDZIs).toHaveBeenCalledTimes(failure === 'manifest' ? 2 : 0);
      expect(addBakedDZIsToOSD).not.toHaveBeenCalled();
      expect(renderGenerationResult).toHaveBeenCalledOnce();
      expect(location.pathname + location.search).toBe(shared);
    } finally { pipeline.clearDynamicMap({}); frame.mockRestore(); }
  });

  it.each(['manifest', 'DZI'])('drops a late initial %s after navigation', async delayed => {
    history.replaceState(null, '', '/');
    const lookup = deferred<Awaited<ReturnType<typeof probeBakedDZIs>>>();
    vi.mocked(probeBakedDZIs).mockReturnValue(lookup.promise);
    const { startInitialDaily } = await import('../src/initial-daily');
    const pipeline = await import('../src/dynamic-map');
    const osd = { addOnceHandler: vi.fn(), world: { removeItem: vi.fn() } };
    const initial = startInitialDaily(parseURL(), Promise.resolve({ osd: osd as any, map: 'dynamic-main-branch' }))!;
    await vi.waitFor(() => expect(osd.addOnceHandler).toHaveBeenCalledOnce());
    const [event, leaveMap] = osd.addOnceHandler.mock.calls[0];
    expect(event).toBe('map-change-start');
    if (delayed === 'manifest') leaveMap();
    const placement = { pw: 0, x: 0, y: 0, width: 100, bust: '1', dziUrl: '/map.dzi' };
    lookup.resolve({ baked: true, prefix: 'daily', placements: [placement], decorationsBaked: true, fullPixelsBaked: true });
    await initial.tiles;
    if (delayed === 'DZI') {
      expect(addBakedDZIsToOSD).toHaveBeenCalledOnce();
      leaveMap();
      const item = {};
      vi.mocked(addBakedDZIsToOSD).mock.calls[0][2]!(item, placement);
      expect(osd.world.removeItem).toHaveBeenCalledExactlyOnceWith(item);
    } else expect(addBakedDZIsToOSD).not.toHaveBeenCalled();
    const onRequestStateChange = vi.fn();
    expect(await pipeline.runDynamicMapFromURL({ viewer: osd, onRequestStateChange }, false, initial)).toBeNull();
    expect(onRequestStateChange).not.toHaveBeenCalled();
    expect(parseURL().seed).toBeUndefined();
  });

  it('does not reuse a normal starting loadout for a daily run of the same seed', async () => {
    const frame = livePipeline();
    const pipeline = await import('../src/dynamic-map');
    await pipeline.runDynamicMap(304782898, false, { viewer: {} });
    const normal = vi.mocked(getCachedGeneration).mock.calls.at(-1)![0];
    await pipeline.runDynamicMap(304782898, true, { viewer: {} });
    const daily = vi.mocked(getCachedGeneration).mock.calls.at(-1)![0];
    expect(normal).not.toBe(daily);
    expect(daily).toContain('|daily-loadout-v1');
    expect(daily).toBe(pipeline.dailyCacheKey(304782898));
    expect(generateDynamicMap).toHaveBeenLastCalledWith(expect.objectContaining({ seed: 304782898, dailySeed: true }));
    frame.mockRestore();
  });
  it('reopens the cached Regular map after NG+ and Nightmare on the same seed', async () => {
    const frame = livePipeline(), pipeline = await import('../src/dynamic-map');
    const entries = new Map<string, Awaited<ReturnType<typeof generateDynamicMap>>>();
    vi.mocked(getCachedGeneration).mockImplementation(async key => entries.get(key) ?? null);
    vi.mocked(cacheGeneration).mockImplementation(async (key, _seed, result) => { entries.set(key, result); });
    const viewer = {}, seed = 195331;
    try {
      const regular = await pipeline.runDynamicMap(seed, false, { viewer });
      expect(regular).toMatchObject({ gameMode: 'normal', ngPlus: 0 });
      expect(await pipeline.runDynamicMap(seed, false, { viewer, ngPlus: 1 })).toMatchObject({ gameMode: 'normal', ngPlus: 1 });
      expect(await pipeline.runDynamicMap(seed, false, { viewer, gameMode: 'nightmare' })).toMatchObject({ gameMode: 'nightmare', ngPlus: 0 });
      expect(await pipeline.runDynamicMap(seed, false, { viewer })).toBe(regular);
      expect(entries.size).toBe(3);
      expect(generateDynamicMap).toHaveBeenCalledTimes(3);
    } finally { pipeline.clearDynamicMap(viewer); frame.mockRestore(); }
  });
  it('keeps concurrent background normal/daily comparisons and their cache entries separate', async () => {
    const frame = livePipeline();
    const pipeline = await import('../src/dynamic-map');
    const normal = pipeline.ensureSeedCached(304782898, false);
    const daily = pipeline.ensureSeedCached(304782898, true);
    expect(daily).not.toBe(normal);
    expect(pipeline.ensureSeedCached(304782898, true)).toBe(daily);
    expect(await Promise.all([normal, daily])).toEqual([true, true]);
    const keys = vi.mocked(cacheGeneration).mock.calls.map(call => call[0]);
    expect(new Set(keys).size).toBe(2);
    expect(keys).toContain(pipeline.dailyCacheKey(304782898));
    expect(vi.mocked(generateDynamicMap).mock.calls.map(([request]) => request.dailySeed)).toEqual([false, true]);
    frame.mockRestore();
  });
  it('retains explicit pillar identity in daily generation cache keys', async () => {
    const frame = livePipeline();
    const pipeline = await import('../src/dynamic-map');
    await pipeline.runDynamicMap(304782898, true, { viewer: {} });
    const defaults = vi.mocked(cacheGeneration).mock.calls.at(-1)![0];
    vi.mocked(getPillarFlagsFromURL).mockReturnValue(['secret_orb']);
    await pipeline.runDynamicMap(304782898, true, { viewer: {} });
    expect(vi.mocked(cacheGeneration).mock.calls.at(-1)![0]).not.toBe(defaults);
    frame.mockRestore();
  });

  it.each(['success', 'failure'])('discards an obsolete URL seed lookup after leaving for a static map (%s)', async outcome => {
    const frame = livePipeline(), lookup = deferred<number>();
    vi.mocked(fetchDailySeed).mockReturnValueOnce(lookup.promise);
    const pipeline = await import('../src/dynamic-map');
    const options = { viewer: {}, onLoadingChange: vi.fn(), onSeedResolved: vi.fn(), onPOIsReady: vi.fn() };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const pending = pipeline.runDynamicMapFromURL(options);
      expect(fetchDailySeed).toHaveBeenCalledOnce();
      pipeline.clearDynamicMap(options.viewer);
      history.replaceState(null, '', '/?x=300&y=400&z=10');
      const staticURL = location.href;
      if (outcome === 'success') lookup.resolve(today);
      else lookup.reject(new Error('offline'));
      expect(await pending).toBeNull();
      expect(location.href).toBe(staticURL);
      expect(pipeline.getCurrentDynamicSeed()).toBeNull();
      expect(initTelescope).not.toHaveBeenCalled();
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(renderGenerationResult).not.toHaveBeenCalled();
      expect(options.onSeedResolved).not.toHaveBeenCalled();
      expect(options.onPOIsReady).not.toHaveBeenCalled();
      expect(options.onLoadingChange).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
    } finally { pipeline.clearDynamicMap(options.viewer); warning.mockRestore(); frame.mockRestore(); }
  });

  it.each(['success', 'failure'])('keeps the newer custom seed when an earlier Daily lookup finishes (%s)', async outcome => {
    const frame = livePipeline(), lookup = deferred<number>();
    vi.mocked(fetchDailySeed).mockReturnValueOnce(lookup.promise);
    const pipeline = await import('../src/dynamic-map');
    const old = { viewer: {}, onSeedResolved: vi.fn(), onPOIsReady: vi.fn() };
    const current = { viewer: {}, onSeedResolved: vi.fn(), onPOIsReady: vi.fn() };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const pending = pipeline.runDynamicMapFromURL(old);
      updateURLWithSeed(77, false);
      expect(await pipeline.runDynamicMap(77, false, current)).toMatchObject({ seed: 77 });
      const currentURL = location.href;
      if (outcome === 'success') lookup.resolve(today);
      else lookup.reject(new Error('offline'));
      expect(await pending).toBeNull();
      expect(location.href).toBe(currentURL);
      expect(pipeline.getCurrentDynamicSeed()).toBe(77);
      expect(pipeline.getLastGenerationResult()).toMatchObject({ seed: 77 });
      expect(generateDynamicMap).toHaveBeenCalledOnce();
      expect(renderGenerationResult).toHaveBeenCalledOnce();
      expect(old.onSeedResolved).not.toHaveBeenCalled();
      expect(old.onPOIsReady).not.toHaveBeenCalled();
      expect(current.onSeedResolved).toHaveBeenCalledExactlyOnceWith(77, false);
      expect(warning).not.toHaveBeenCalled();
    } finally { pipeline.clearDynamicMap(current.viewer); warning.mockRestore(); frame.mockRestore(); }
  });

  it('lets only the latest URL request start a map when both await the shared Daily lookup', async () => {
    const frame = livePipeline(), lookup = deferred<number>();
    vi.mocked(fetchDailySeed).mockReturnValue(lookup.promise);
    const pipeline = await import('../src/dynamic-map');
    const first = { viewer: {}, onSeedResolved: vi.fn() }, second = { viewer: {}, onSeedResolved: vi.fn() };
    try {
      const a = pipeline.runDynamicMapFromURL(first), b = pipeline.runDynamicMapFromURL(second);
      lookup.resolve(today);
      expect(await a).toBeNull();
      expect(await b).toMatchObject({ seed: today });
      expect(first.onSeedResolved).not.toHaveBeenCalled();
      expect(second.onSeedResolved).toHaveBeenCalledExactlyOnceWith(today, true);
      expect(generateDynamicMap).toHaveBeenCalledOnce();
      expect(parseURL()).toMatchObject({ seed: today, dailySeed: true });
    } finally { pipeline.clearDynamicMap(second.viewer); frame.mockRestore(); }
  });

  it('does not generate or pin a fabricated Daily when the published seed cannot be read', async () => {
    const frame = livePipeline();
    vi.mocked(fetchDailySeed).mockRejectedValue(new Error('offline'));
    const pipeline = await import('../src/dynamic-map');
    const onRequestStateChange = vi.fn();
    try {
      await expect(pipeline.runDynamicMapFromURL({ viewer: {}, onRequestStateChange })).rejects.toThrow('offline');
      expect(parseURL().seed).toBeUndefined();
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(onRequestStateChange).toHaveBeenLastCalledWith(false);
    } finally { pipeline.clearDynamicMap({}); frame.mockRestore(); }
  });
});
afterEach(() => { history.replaceState(null, '', '/'); });

describe('pending map replacement ownership', () => {
  function barrier() {
    let resolve!: () => void;
    return { promise: new Promise<void>(done => { resolve = done; }), resolve: () => resolve() };
  }
  function fixture() {
    const cache = new Map<string, any>();
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(false);
    vi.mocked(initTelescope).mockResolvedValue();
    vi.mocked(getCachedGeneration).mockImplementation(async key => cache.get(key) ?? null);
    vi.mocked(cacheGeneration).mockImplementation(async (key, _seed, result) => { cache.set(key, result); });
    vi.mocked(generateDynamicMap).mockImplementation(async ({ seed, unlocks }) => ({ seed, ngPlus: 0,
      isNGP: false, worldSize: 70, worldCenter: 35, tileLayers: [{}], biomeData: {},
      poisByPW: { '0,0': [{ type: 'item', item: 'heart', id: `${seed}-${unlocks ? 'restricted' : 'all'}` }] },
      pixelScenesByPW: {}, parallelWorlds: [0] } as any));
    vi.mocked(renderGenerationResult).mockResolvedValue();
    vi.mocked(prefetchAllSceneBitmaps).mockResolvedValue();
    vi.mocked(getAllPOIsFlat).mockImplementation(result => Object.values(result.poisByPW).flat() as any);
    vi.mocked(hasDynamicOverlays).mockReturnValue(true);
    vi.mocked(prepareInstantTerrainResources).mockResolvedValue();
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    return { frame, viewer: {} };
  }

  it('retires outgoing terrain before Daily lookup and early GPU preparation, exactly once', async () => {
    const f = fixture(), lookup = barrier();
    const pipeline = await import('../src/dynamic-map');
    try {
      await pipeline.runDynamicMap(71, false, f);
      vi.mocked(clearDynamicOverlays).mockClear();
      vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
      vi.mocked(prewarmInstantTerrain).mockClear();
      vi.mocked(prewarmMapPresentation).mockClear();
      vi.mocked(fetchDailySeed).mockImplementationOnce(() => lookup.promise.then(() => today));
      const pending = pipeline.runDynamicMap(72, false, f);
      expect(clearDynamicOverlays).toHaveBeenCalledOnce();
      expect(prewarmInstantTerrain).not.toHaveBeenCalled();
      expect(vi.mocked(clearDynamicOverlays).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(prewarmMapPresentation).mock.invocationCallOrder[0]);
      lookup.resolve();
      expect(await pending).toMatchObject({ seed: 72 });
      expect(clearDynamicOverlays).toHaveBeenCalledOnce();
      expect(prewarmInstantTerrain).toHaveBeenCalledOnce();
    } finally { lookup.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('starts storage and artwork before probing a cold GPU on a new seed', async () => {
    const f = fixture(), presentation = barrier(), cacheLookup = barrier();
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    vi.mocked(getCachedGeneration).mockImplementationOnce(async () => { await cacheLookup.promise; return null; });
    vi.mocked(initTelescope).mockImplementationOnce(() => presentation.promise);
    const pipeline = await import('../src/dynamic-map');
    try {
      const pending = pipeline.runDynamicMap(72, false, f);
      await vi.waitFor(() => expect(initTelescope).toHaveBeenCalledExactlyOnceWith({ presentationOnly: true }));
      expect(prewarmInstantTerrain).not.toHaveBeenCalled();
      expect(prewarmMapPresentation).toHaveBeenCalledOnce();
      expect(vi.mocked(prewarmMapPresentation).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(initTelescope).mock.invocationCallOrder[0]);
      expect(generateDynamicMap).not.toHaveBeenCalled();
      cacheLookup.resolve();
      await vi.waitFor(() => expect(vi.mocked(initTelescope).mock.calls).toEqual([[{ presentationOnly: true }], [{ workerLayout: false }]]));
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(prewarmInstantTerrain).not.toHaveBeenCalled();
      presentation.resolve();
      expect(await pending).toMatchObject({ seed: 72 });
      expect(prewarmInstantTerrain).toHaveBeenCalledOnce();
    } finally { cacheLookup.resolve(); presentation.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('dispatches a desktop miss during artwork decoding without publishing before it is ready', async () => {
    const f = fixture(), art = barrier(), lookup = barrier();
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    const parallel = vi.spyOn(await import('../src/telescope/parallel-pipeline'), 'useParallelPipeline').mockReturnValue(true);
    const pipeline = await import('../src/dynamic-map');
    vi.mocked(initTelescope).mockImplementationOnce(() => art.promise);
    vi.mocked(getCachedGeneration).mockImplementationOnce(async () => { await lookup.promise; return null; });
    try {
      const pending = pipeline.runDynamicMap(731, false, f);
      await vi.waitFor(() => expect(getCachedGeneration).toHaveBeenCalledOnce());
      expect(generateDynamicMap).not.toHaveBeenCalled();
      lookup.resolve();
      await vi.waitFor(() => expect(generateDynamicMap).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ seed: 731, onInventory: expect.any(Function) })));
      expect(renderGenerationResult).not.toHaveBeenCalled();
      expect(cacheGeneration).not.toHaveBeenCalled();
      art.resolve();
      expect(await pending).toMatchObject({ seed: 731 });
      expect(renderGenerationResult).toHaveBeenCalledOnce();
    } finally { lookup.resolve(); art.resolve(); parallel.mockRestore(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('cancels a pending scene join without presenting or saving an obsolete scan', async () => {
    const f = fixture(), art = barrier();
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    const parallel = vi.spyOn(await import('../src/telescope/parallel-pipeline'), 'useParallelPipeline').mockReturnValue(true);
    const pipeline = await import('../src/dynamic-map');
    vi.mocked(initTelescope).mockImplementationOnce(() => art.promise);
    try {
      const pending = pipeline.runDynamicMap(732, false, f);
      await vi.waitFor(() => expect(generateDynamicMap).toHaveBeenCalledOnce());
      pipeline.clearDynamicMap(f.viewer);
      art.resolve();
      expect(await pending).toBeNull();
      expect(renderGenerationResult).not.toHaveBeenCalled();
      expect(cacheGeneration).not.toHaveBeenCalled();
    } finally { art.resolve(); parallel.mockRestore(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('prepares cached geometry while artwork is pending if there is no saved viewport', async () => {
    const f = fixture(), artwork = barrier(), hit = vi.fn();
    const pipeline = await import('../src/dynamic-map');
    try {
      const saved = await pipeline.runDynamicMap(71, false, f);
      pipeline.clearDynamicMap(f.viewer);
      vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
      vi.mocked(initTelescope).mockClear().mockImplementationOnce(() => artwork.promise);
      vi.mocked(generateDynamicMap).mockClear(); vi.mocked(prewarmParallelWorlds).mockClear();
      vi.mocked(prepareInstantTerrainResources).mockClear(); vi.mocked(renderGenerationResult).mockClear();
      const pending = pipeline.runDynamicMap(71, false, { ...f, onGenerationCacheHit: hit });
      await vi.waitFor(() => expect(prepareInstantTerrainResources).toHaveBeenCalledWith(saved, expect.any(Function)));
      expect(hit).toHaveBeenCalledOnce();
      expect(renderGenerationResult).not.toHaveBeenCalled();
      artwork.resolve();
      expect(await pending).toBe(saved);
      expect(initTelescope).toHaveBeenCalledExactlyOnceWith({ presentationOnly: true });
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(prewarmParallelWorlds).not.toHaveBeenCalled();
      expect(prepareInstantTerrainResources).toHaveBeenCalledOnce();
    } finally { artwork.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('continues live restoration while the matching completed camera decodes', async () => {
    const f = fixture();
    const pipeline = await import('../src/dynamic-map');
    const shown = barrier();
    const snapshot = vi.spyOn(await import('../src/telescope/opening-camera'), 'showOpeningCamera')
      .mockImplementationOnce(() => shown.promise);
    try {
      const saved = await pipeline.runDynamicMap(71, false, f);
      pipeline.clearDynamicMap(f.viewer);
      vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
      vi.mocked(getCachedGeneration).mockImplementationOnce(async (_, header) => {
        header?.({ seed: 71, gameMode: 'normal', ngPlus: 0, skyStartedAt: 123 });
        return { ...saved, skyStartedAt: 123 };
      });
      vi.mocked(prewarmInstantTerrain).mockClear();
      vi.mocked(prepareInstantTerrainResources).mockClear();
      const opening = pipeline.runDynamicMap(71, false, f);
      await vi.waitFor(() => expect(snapshot).toHaveBeenCalledOnce());
      expect((await opening)?.seed).toBe(71);
      expect(prewarmInstantTerrain).toHaveBeenCalledOnce();
      expect(prepareInstantTerrainResources).toHaveBeenCalledOnce();
    } finally { shown.resolve(); snapshot.mockRestore(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('paints while the generation is saving and reports completion after its transaction settles', async () => {
    const f = fixture(), save = barrier(), state = vi.fn();
    const pipeline = await import('../src/dynamic-map');
    vi.mocked(cacheGeneration).mockImplementationOnce(() => save.promise);
    try {
      const pending = pipeline.runDynamicMap(71, false, { ...f, onRequestStateChange: state });
      await vi.waitFor(() => expect(renderGenerationResult).toHaveBeenCalledOnce());
      expect(state).toHaveBeenLastCalledWith(true);
      expect(pipeline.getCompletedDynamicSeed()).toBeNull();
      save.resolve(); await pending;
      expect(pipeline.getCompletedDynamicSeed()).toBe(71);
      expect(state).toHaveBeenLastCalledWith(false);
    } finally { save.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('keeps the completed renderer alive while confirming the same seed is redundant', async () => {
    const f = fixture(), lookup = barrier();
    const pipeline = await import('../src/dynamic-map');
    try {
      const current = await pipeline.runDynamicMap(71, false, f);
      vi.mocked(cancelPendingDynamicTerrain).mockClear();
      vi.mocked(fetchDailySeed).mockImplementationOnce(() => lookup.promise.then(() => today));
      const pending = pipeline.runDynamicMap(71, false, f);
      expect(cancelPendingDynamicTerrain).not.toHaveBeenCalled();
      lookup.resolve();
      expect(await pending).toBe(current);
      expect(cancelPendingDynamicTerrain).not.toHaveBeenCalled();
      expect(generateDynamicMap).toHaveBeenCalledOnce();
      expect(renderGenerationResult).toHaveBeenCalledOnce();
    } finally { lookup.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it.each(['daily', 'previous-daily'] as const)('retires same-seed live terrain before confirming a baked %s replacement', async prefix => {
    const f = fixture(), lookup = barrier(), seed = prefix === 'daily' ? today : previous;
    const pipeline = await import('../src/dynamic-map');
    try {
      const live = await pipeline.runDynamicMap(seed, true, f);
      const baked = { ...live!, tileLayers: [] };
      vi.mocked(shouldUseBakedTerrain).mockReturnValue(true);
      vi.mocked(cancelPendingDynamicTerrain).mockClear();
      vi.mocked(initTelescope).mockClear();
      vi.mocked(fetchDailySeed).mockImplementationOnce(() => lookup.promise.then(() => today));
      vi.mocked(fetchBakedGeneration).mockResolvedValue(baked);
      vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix, decorationsBaked: true,
        fullPixelsBaked: true, placements: [{ pw: 0, x: 0, y: 0, width: 100, bust: 'published', dziUrl: `/${prefix}.dzi` }] });
      const pending = pipeline.runDynamicMap(seed, false, f);
      expect(cancelPendingDynamicTerrain).toHaveBeenCalledOnce();
      lookup.resolve();
      expect(await pending).toBe(baked);
      expect(cancelPendingDynamicTerrain).toHaveBeenCalledOnce();
      expect(initTelescope).not.toHaveBeenCalled();
      expect(generateDynamicMap).toHaveBeenCalledOnce(); // only the original live map
    } finally { lookup.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('restarts the cached outgoing map when selected again after its renderer was retired', async () => {
    const f = fixture(), lookup = barrier();
    const pipeline = await import('../src/dynamic-map');
    try {
      const original = await pipeline.runDynamicMap(71, false, f);
      vi.mocked(fetchDailySeed).mockImplementationOnce(() => lookup.promise.then(() => today));
      const pending = pipeline.runDynamicMap(72, false, f);
      expect(await pipeline.runDynamicMap(71, false, f)).toBe(original);
      expect(renderGenerationResult).toHaveBeenCalledTimes(2); // restore the stopped renderer
      expect(generateDynamicMap).toHaveBeenCalledOnce(); // reuse saved geometry
      lookup.resolve();
      expect(await pending).toBeNull();
      expect(pipeline.getCurrentDynamicSeed()).toBe(71);
    } finally { lookup.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it.each([false, true])('does not retire the winner when an obsolete Daily lookup settles (failure=%s)', async fails => {
    const f = fixture(), lookup = barrier();
    const pipeline = await import('../src/dynamic-map');
    try {
      await pipeline.runDynamicMap(71, false, f);
      vi.mocked(clearDynamicOverlays).mockClear();
      vi.mocked(fetchDailySeed).mockImplementationOnce(async () => {
        await lookup.promise; if (fails) throw new Error('offline'); return today;
      });
      const pending = pipeline.runDynamicMap(72, false, f);
      expect(clearDynamicOverlays).toHaveBeenCalledOnce();
      expect(await pipeline.runDynamicMap(73, false, f)).toMatchObject({ seed: 73 });
      vi.mocked(clearDynamicOverlays).mockClear();
      lookup.resolve();
      expect(await pending).toBeNull();
      expect(clearDynamicOverlays).not.toHaveBeenCalled();
      expect(pipeline.getLastGenerationResult()).toMatchObject({ seed: 73 });
    } finally { lookup.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('does not let a reentrant replacement callback retire the completed map it reselected', async () => {
    const f = fixture();
    const pipeline = await import('../src/dynamic-map');
    try {
      const current = await pipeline.runDynamicMap(today, true, f);
      vi.mocked(cancelPendingDynamicTerrain).mockClear();
      let replay: Promise<unknown> | undefined;
      expect(await pipeline.runDynamicMap(72, false, { ...f, onMapReplacementStart: () => {
        replay = pipeline.runDynamicMap(today, true, f);
      } })).toBeNull();
      expect(await replay).toBe(current);
      expect(cancelPendingDynamicTerrain).not.toHaveBeenCalled();
      expect(renderGenerationResult).toHaveBeenCalledOnce();
    } finally { pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it.each(['assets', 'generation', 'presentation'])(
    'does not mistake the incoming seed for the completed outgoing map while waiting for %s', async stage => {
      const f = fixture(), started = barrier(), resume = barrier();
      const pipeline = await import('../src/dynamic-map');
      try {
        const old = await pipeline.runDynamicMap(71, false, f);
        expect(old).toMatchObject({ seed: 71 });
        if (stage === 'assets') vi.mocked(initTelescope).mockImplementationOnce(async () => {
          started.resolve(); await resume.promise;
        });
        else if (stage === 'generation') {
          const generate = vi.mocked(generateDynamicMap).getMockImplementation()!;
          vi.mocked(generateDynamicMap).mockImplementationOnce(async options => {
            started.resolve(); await resume.promise; return generate(options);
          });
        } else vi.mocked(renderGenerationResult).mockImplementationOnce(async () => {
          started.resolve(); await resume.promise;
        });
        const obsoletePOIs = vi.fn(), currentPOIs = vi.fn();
        const outgoing = pipeline.runDynamicMap(72, false, { ...f, onPOIsReady: obsoletePOIs });
        await started.promise;
        expect(pipeline.getCurrentDynamicSeed()).toBe(72);
        expect(pipeline.getLastGenerationResult()).toBe(old);
        const incoming = await pipeline.runDynamicMap(72, false, { ...f, onPOIsReady: currentPOIs });
        expect(incoming).toMatchObject({ seed: 72 });
        expect(currentPOIs).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: '72-all' })]);
        expect(obsoletePOIs).not.toHaveBeenCalled();
        resume.resolve();
        expect(await outgoing).toBeNull();
        expect(pipeline.getLastGenerationResult()).toBe(incoming);

        // A genuinely completed map still takes the original cheap reuse path.
        const generated = vi.mocked(generateDynamicMap).mock.calls.length;
        const rendered = vi.mocked(renderGenerationResult).mock.calls.length;
        expect(await pipeline.runDynamicMap(72, false, { ...f, onPOIsReady: currentPOIs })).toBe(incoming);
        expect(generateDynamicMap).toHaveBeenCalledTimes(generated);
        expect(renderGenerationResult).toHaveBeenCalledTimes(rendered);
        if (stage === 'presentation') expect(generated).toBe(2); // A and B; the repeat reuses B's cache.
      } finally { resume.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
    },
  );

  it('publishes the requested unlock variant when that same-seed replacement is requested again', async () => {
    const f = fixture(), started = barrier(), resume = barrier();
    const pipeline = await import('../src/dynamic-map');
    try {
      const all = await pipeline.runDynamicMap(71, false, f);
      expect(all!.poisByPW['0,0'][0].id).toBe('71-all');
      vi.mocked(getUrlUnlockKind).mockReturnValue('none');
      vi.mocked(renderGenerationResult).mockImplementationOnce(async () => { started.resolve(); await resume.promise; });
      const obsoletePOIs = vi.fn(), currentPOIs = vi.fn();
      const pending = pipeline.runDynamicMap(71, false, { ...f, onPOIsReady: obsoletePOIs });
      await started.promise;
      const restricted = await pipeline.runDynamicMap(71, false, { ...f, onPOIsReady: currentPOIs });
      expect(restricted!.poisByPW['0,0'][0].id).toBe('71-restricted');
      expect(currentPOIs).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: '71-restricted' })]);
      resume.resolve(); expect(await pending).toBeNull();
      expect(obsoletePOIs).not.toHaveBeenCalled();
      expect(pipeline.getLastGenerationResult()).toBe(restricted);
    } finally { resume.resolve(); pipeline.clearDynamicMap(f.viewer); f.frame.mockRestore(); }
  });

  it('retries a failed incoming seed instead of returning the previous seed as a successful result', async () => {
    const f = fixture(), error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const pipeline = await import('../src/dynamic-map');
    try {
      const old = await pipeline.runDynamicMap(71, false, f);
      vi.mocked(generateDynamicMap).mockRejectedValueOnce(new Error('generation failed'));
      expect(await pipeline.runDynamicMap(72, false, f)).toBeNull();
      expect(pipeline.getLastGenerationResult()).toBe(old);
      expect(error).toHaveBeenCalledOnce();
      const pois = vi.fn();
      expect(await pipeline.runDynamicMap(72, false, { ...f, onPOIsReady: pois })).toMatchObject({ seed: 72 });
      expect(pois).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ id: '72-all' })]);
      expect(generateDynamicMap).toHaveBeenCalledTimes(3);
    } finally { pipeline.clearDynamicMap(f.viewer); error.mockRestore(); f.frame.mockRestore(); }
  });
});

/** Exercise main's actual wiring with a small host, without booting OSD. */
function mainFunction(start: string, end: string, dependencies: Record<string, unknown>, name: string) {
  const source = readFileSync('src/main.ts', 'utf8').replace(/\r\n/g, '\n');
  const offset = source.indexOf(start), stop = source.indexOf(end, offset);
  expect(offset).toBeGreaterThanOrEqual(0); expect(stop).toBeGreaterThan(offset);
  const js = transpileModule(source.slice(offset, stop), { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(dependencies), `${js}\nreturn ${name};`)(...Object.values(dependencies));
}

describe('dynamic seed URL identity', () => {
  it.each([['daily', today], ['previous-daily', previous]] as const)(
    'switches the same seed from forced live GPU to baked %s without generating again', async (prefix, seed) => {
      history.replaceState(null, '', `/?m=dy&se=${seed}&ds=1&terrain=gpu&nb=1`);
      vi.mocked(shouldUseBakedTerrain).mockImplementation(search => !new URLSearchParams(search).has('nb'));
      vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
      const live = { seed, ngPlus: 0, isNGP: false, worldSize: 70, worldCenter: 35,
        tileLayers: [{}], biomeData: {}, poisByPW: {}, pixelScenesByPW: {}, parallelWorlds: [0] } as any;
      const baked = { ...live, tileLayers: [] };
      vi.mocked(initTelescope).mockResolvedValue();
      vi.mocked(generateDynamicMap).mockResolvedValue(live);
      vi.mocked(getCachedGeneration).mockResolvedValue(null);
      vi.mocked(cacheGeneration).mockResolvedValue();
      vi.mocked(renderGenerationResult).mockResolvedValue();
      vi.mocked(prefetchAllSceneBitmaps).mockResolvedValue();
      vi.mocked(prepareInstantTerrainResources).mockResolvedValue();
      vi.mocked(hasDynamicOverlays).mockReturnValue(true);
      vi.mocked(fetchBakedGeneration).mockResolvedValue(baked);
      const placements = [{ pw: 0, x: 0, y: 0, width: 100, bust: 'published', dziUrl: `/${prefix}.dzi` }];
      vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix, placements,
        decorationsBaked: true, fullPixelsBaked: false });
      const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
      const pipeline = await import('../src/dynamic-map');
      try {
        expect(await pipeline.runDynamicMapFromURL({ viewer: {} })).toBe(live);
        expect(generateDynamicMap).toHaveBeenCalledOnce();
        expect(probeBakedDZIs).not.toHaveBeenCalled();
        vi.mocked(initTelescope).mockClear();
        vi.mocked(generateDynamicMap).mockClear();
        vi.mocked(prepareInstantTerrainResources).mockClear();
        vi.mocked(renderGenerationResult).mockClear();

        // The real Daily/Previous button removes this override before calling
        // the same pipeline. Same-seed deduplication must include that change.
        const url = new URL(location.href); url.searchParams.delete('nb');
        history.replaceState(null, '', url);
        expect(await pipeline.runDynamicMapFromURL({ viewer: {} })).toBe(baked);
        expect(probeBakedDZIs).toHaveBeenCalledExactlyOnceWith(prefix, seed, undefined, expect.any(Function));
        expect(addBakedDZIsToOSD).toHaveBeenCalledOnce();
        expect(fetchBakedGeneration).toHaveBeenCalledWith(prefix, ['left', 'middle', 'right'], seed, String(seed),
          expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(initTelescope).not.toHaveBeenCalled();
        expect(generateDynamicMap).not.toHaveBeenCalled();
        expect(prepareInstantTerrainResources).not.toHaveBeenCalled();
        expect(vi.mocked(renderGenerationResult).mock.calls[0].slice(6, 9)).toEqual([placements, true, true]);
        expect(vi.mocked(renderGenerationResult).mock.calls[0][11]).toBe(false);
        expect(location.search).toContain('terrain=gpu');
        // With the baked route already active, repeated selection is harmless.
        expect(await pipeline.runDynamicMapFromURL({ viewer: {} })).toBe(baked);
        expect(probeBakedDZIs).toHaveBeenCalledOnce();
        expect(renderGenerationResult).toHaveBeenCalledOnce();
      } finally { pipeline.clearDynamicMap({}); frame.mockRestore(); }
    },
  );

  it.each((['daily', 'previous-daily'] as const).flatMap(prefix =>
    [true, false].flatMap(metadata => [true, false].map(dailyFlag => ({
      prefix, seed: prefix === 'daily' ? today : previous, metadata, dailyFlag,
    }))),
  ))('keeps $prefix pixels baked with metadata=$metadata, dailyFlag=$dailyFlag, then prepares live rendering on demand', async ({ prefix, seed, metadata, dailyFlag }) => {
    history.replaceState(null, '', `/?m=dy&se=${seed}${dailyFlag ? '&ds=1' : ''}`);
    vi.mocked(isInstantTerrainEnabled).mockReturnValue(true);
    const viewer = {}, placements = [{ pw: 0, x: 0, y: 0, width: 100, bust: '1', dziUrl: `/${prefix}.dzi` }];
    const generated = { seed, ngPlus: 0, isNGP: false, worldSize: 70, worldCenter: 35,
      tileLayers: metadata ? [] : [{}], biomeData: {}, poisByPW: {}, pixelScenesByPW: {}, parallelWorlds: [0] } as any;
    vi.mocked(fetchBakedGeneration).mockResolvedValue(metadata ? generated : null);
    vi.mocked(probeBakedDZIs).mockResolvedValue({ baked: true, prefix, placements, decorationsBaked: true, fullPixelsBaked: true });
    vi.mocked(initTelescope).mockResolvedValue();
    vi.mocked(getCachedGeneration).mockResolvedValue(null);
    vi.mocked(generateDynamicMap).mockImplementation(async options => {
      const result = { ...generated, seed: options.seed, tileLayers: [{}] };
      options.onTerrainReady?.(result);
      return result;
    });
    vi.mocked(cacheGeneration).mockResolvedValue();
    vi.mocked(renderGenerationResult).mockResolvedValue();
    vi.mocked(prefetchAllSceneBitmaps).mockResolvedValue();
    vi.mocked(prepareInstantTerrainResources).mockResolvedValue();
    vi.mocked(prewarmAlt).mockResolvedValue();
    const frames: FrameRequestCallback[] = [];
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
    const flushFrames = async () => {
      for (const callback of frames.splice(0)) callback(0);
      await new Promise(resolve => setTimeout(resolve, 0));
    };
    const pipeline = await import('../src/dynamic-map');
    try {
      const result = await pipeline.runDynamicMapFromURL({ viewer });
      await flushFrames();
      expect(addBakedDZIsToOSD).toHaveBeenCalledOnce();
      expect(prewarmInstantTerrain).not.toHaveBeenCalled();
      expect(prewarmMapPresentation).not.toHaveBeenCalled();
      expect(prepareInstantTerrainResources).not.toHaveBeenCalled();
      expect(prefetchAllSceneBitmaps).not.toHaveBeenCalled();
      expect(initTelescope).not.toHaveBeenCalled();
      expect(generateDynamicMap).not.toHaveBeenCalled();
      expect(prewarmParallelWorlds).not.toHaveBeenCalled();
      if (metadata) {
        expect(result).toMatchObject({ seed });
        expect(vi.mocked(renderGenerationResult).mock.calls[0].slice(6, 9)).toEqual([placements, true, true]);
        expect(prewarmAlt).toHaveBeenCalledExactlyOnceWith(seed, prefix === 'daily' || dailyFlag, false, 'normal', 0);
        vi.mocked(hasDynamicOverlays).mockReturnValue(true);
        expect(await pipeline.runDynamicMapFromURL({ viewer })).toBe(result);
        expect(renderGenerationResult).toHaveBeenCalledOnce();
      } else {
        expect(result).toBeNull();
        expect(fetchBakedGeneration).toHaveBeenLastCalledWith(prefix, ['left', 'middle', 'right'], seed, '1',
          expect.objectContaining({ signal: expect.any(AbortSignal) }));
        expect(renderGenerationResult).not.toHaveBeenCalled();
        expect(prewarmAlt).not.toHaveBeenCalled();
      }

      // Removing baked-map preparation must not disable it for a custom seed.
      const live = await pipeline.runDynamicMap(77, false, { viewer });
      expect(live).toMatchObject({ seed: 77, tileLayers: [{}] });
      await flushFrames();
      expect(prepareInstantTerrainResources).toHaveBeenCalledWith(live, expect.any(Function));
      expect(prefetchAllSceneBitmaps).toHaveBeenCalledOnce();
      expect(prewarmAlt).toHaveBeenLastCalledWith(77, false, false, 'normal', 0);
    } finally { pipeline.clearDynamicMap(viewer); frame.mockRestore(); }
  });

  it.each(['1', 'true', undefined])('honours an explicit seed with daily flag %s without consulting today', async daily => {
    history.replaceState(null, '', `/?m=dy&se=${previous}${daily ? `&ds=${daily}` : ''}&poi=previous-wand&sr=1`);
    const url = location.href;
    vi.mocked(fetchDailySeed).mockRejectedValue(new Error('offline'));
    const { resolveSeed } = await import('../src/dynamic-map');
    expect(await resolveSeed()).toEqual({ seed: previous, isDaily: !!daily });
    expect(fetchDailySeed).not.toHaveBeenCalled();
    expect(location.href).toBe(url);
  });

  it.each(['?m=dy&ds=1', '?m=dy&ds=true', '?m=dy'])('resolves today for unpinned URL %s', async query => {
    history.replaceState(null, '', `/${query}`);
    const { resolveSeed } = await import('../src/dynamic-map');
    expect(await resolveSeed()).toEqual({ seed: today, isDaily: true });
    expect(fetchDailySeed).toHaveBeenCalledOnce();
    expect(parseURL()).toMatchObject({ seed: today, dailySeed: true });
  });

  it('preserves a previous-daily seed through the URL writer, actual share builder and later reload', async () => {
    history.replaceState(null, '', '/?m=dy&x=7711&y=6847&z=1013&sr=1');
    updateURLWithSeed(previous, true); // The previous-daily button's URL path.
    const share = mainFunction('  const getShareUrl =', '  (window as any).getShareUrl', {
      isDynamicMap, NG_PLUS_MAP, app: { getMap: () => 'dynamic-main-branch' }, getCurrentDynamicSeed: () => previous,
      getCurrentIsDaily: () => true, getEnabledOverlays: () => [], overlayToShort: (value: string) => value,
      getActiveDescriptor: () => 'all', reorderParams,
    }, 'getShareUrl');
    history.replaceState(null, '', share('previous-wand'));
    const { resolveSeed } = await import('../src/dynamic-map');
    expect(await resolveSeed()).toEqual({ seed: previous, isDaily: true });
    expect(parseURL()).toMatchObject({ seed: previous, dailySeed: true, targetPoiId: 'previous-wand', seedReportOpen: true });
    vi.mocked(fetchDailySeed).mockResolvedValue(42); // A later published daily.
    expect(await resolveSeed()).toEqual({ seed: previous, isDaily: true });
    expect(fetchDailySeed).not.toHaveBeenCalled();
  });

  it('passes the pinned previous-daily identity into the initial map pipeline', async () => {
    history.replaceState(null, '', `/?m=dy&se=${previous}&ds=1`);
    vi.mocked(shouldUseBakedTerrain).mockReturnValue(false);
    const pipeline = await import('../src/dynamic-map');
    // Stop at the generator boundary; the real resolver and pipeline have
    // already committed and reported the selected identity by this point.
    vi.mocked(initTelescope).mockImplementationOnce(async () => { pipeline.clearDynamicMap({}); });
    const onSeedResolved = vi.fn();
    expect(await pipeline.runDynamicMapFromURL({ viewer: {}, onSeedResolved })).toBeNull();
    expect(onSeedResolved).toHaveBeenCalledExactlyOnceWith(previous, true);
  });

  it.each([
    { query: `?se=${previous}&ds=1`, expected: [previous, true] },
    { query: `?se=${previous}`, expected: [previous, false] },
    { query: '?ds=1', expected: null },
    { query: '', expected: [99, true] },
  ])('uses explicit URL identity before saved session for $query', async ({ query, expected }) => {
    history.replaceState(null, '', `/${query}`);
    const run = vi.fn(async () => {}), resolve = vi.fn(async () => {}), options = { gameMode: "normal" };
    const restore = mainFunction('  async function runDynamicMapWithPriority', '\n\n  createDynamicUI', {
      parseURL, NG_PLUS_MAP, app: { getMap: () => "dynamic-main-branch" },
      sessionSeeds: new Map([["dynamic-main-branch", { seed: 99, daily: true, ngPlus: 0 }]]), dynamicOpts: options,
      updateURLWithSeed, runDynamicMap: run, runDynamicMapFromURL: resolve,
    }, 'runDynamicMapWithPriority');
    await restore();
    if (expected) {
      expect(run).toHaveBeenCalledExactlyOnceWith(...expected, options);
      expect(resolve).not.toHaveBeenCalled();
    } else {
      expect(run).not.toHaveBeenCalled();
      expect(resolve).toHaveBeenCalledExactlyOnceWith(options);
    }
  });

  it.each([previous, today])('only prefetches today when it matches the pinned daily seed %s', async seed => {
    history.replaceState(null, '', `/?m=dy&se=${seed}&ds=1`);
    const { startInitialDaily } = await import('../src/initial-daily');
    const osd = { addOnceHandler: vi.fn(), world: {} } as any;
    const startup = startInitialDaily(parseURL(), Promise.resolve({ map: 'dynamic-main-branch', osd }));
    await startup?.tiles;
    await vi.waitFor(() => expect(fetchDailySeed).toHaveBeenCalledOnce());
    await Promise.resolve(); await Promise.resolve();
    if (seed === today) expect(probeBakedDZIs).toHaveBeenCalledExactlyOnceWith('daily', today, undefined, expect.any(Function));
    else expect(probeBakedDZIs).not.toHaveBeenCalled();
    expect(parseURL().seed).toBe(seed);
  });
});
