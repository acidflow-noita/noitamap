import { expect, it } from 'vitest';
import { build } from 'vite';
import { Worker } from 'node:worker_threads';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

it.each([true, false])('preserves shop variants, Holy Mountain exit layers and location-specific NG+ orb floors (full=%s)', async fullPixels => {
  const root = resolve(import.meta.dirname, '..').replaceAll('\\', '/'), bundle = await mkdtemp(resolve(tmpdir(), 'noitamap-scene-biome-'));
  try {
    await build({ configFile: resolve(root, 'vite.config.ts'), publicDir: false, logLevel: 'error',
      plugins: [{ name: 'scene-biome-cache-fixture', enforce: 'pre', transform(code, id) {
        // The public viewer no longer accepts a renderer in the URL. Keep
        // both cache paths under test inside this isolated worker bundle.
        if (id === root + '/src/renderer_settings.ts') return code.replace(
          'export function isInstantTerrainEnabled(): boolean {',
          'export function isInstantTerrainEnabled(): boolean { if (!globalThis.__watercaveFullPixels) return false;'
        );
        if (id === root + '/src/telescope/scene-art.ts') return code + `
          const __originalComposite = compositeSceneBitmap;
          compositeSceneBitmap = (...args) => { globalThis.__sceneComposites++; return __originalComposite(...args); };`;
        if (id === root + '/src/telescope/telescope-osd-bridge.ts') return code + `
          export { sceneRenderKey, compositeSceneBitmap, getScenePngIndex, worldEdgesFor, capturedSceneMasks };
          export function __clearSceneMemory() { liveSceneBitmaps.clear(); }
          export function __warmSceneBuild(result, entrance = [], detailOnTop = false) { currentGenerationId++; return buildSceneBitmaps(result, currentGenerationId, entrance, detailOnTop); }`;
        if (id === root + '/src/telescope/tile-cache.ts') return code
          .replace('export async function getCachedSceneBitmapsBulk(keys: string[]): Promise<Map<string, CachedSceneBitmap>> {',
            'export async function getCachedSceneBitmapsBulk(keys: string[]): Promise<Map<string, CachedSceneBitmap>> { return new Map(keys.filter(key => globalThis.__warmSceneStore.has(key)).map(key => [key, globalThis.__warmSceneStore.get(key)]));')
          .replace('export async function cacheSceneBitmap(key: string, blob: Blob, width: number, height: number): Promise<void> {',
            'export async function cacheSceneBitmap(key: string, blob: Blob, width: number, height: number): Promise<void> { globalThis.__warmSceneStore.set(key, {blob,width,height}); return;');
      } }], build: { outDir: bundle, rollupOptions: { input: root + '/tests/helpers/scene-biome-cache-fixture.ts',
        preserveEntrySignatures: 'strict', output: { entryFileNames: 'fixture.js', manualChunks: () => undefined } } },
    });
    const result: any = await new Promise((done, reject) => {
      const worker = new Worker(resolve(root, 'tests/helpers/watercave-scene-worker.mjs'), {
        workerData: { root, bundle, fullPixels }, stdout: true, stderr: true,
      });
      let result: any, logs = '';
      for (const stream of [worker.stdout, worker.stderr]) stream.on('data', bytes => { logs = (logs + bytes).slice(-7000); });
      const timer = setTimeout(() => { void worker.terminate(); reject(new Error('Scene biome check timed out\n' + logs)); }, 60000);
      worker.on('message', value => { result = value; });
      worker.on('error', error => { clearTimeout(timer); reject(error); });
      worker.on('exit', code => {
        clearTimeout(timer);
        if (code || !result || result.error) reject(new Error((result?.error || 'Exit ' + code) + '\n' + logs));
        else done(result);
      });
    });
    expect(result.diagnostics).toEqual([]);
    if (fullPixels) expect(result.vertical).toEqual({ samplesChecked: 692, pixelsChecked: 387200, clouds: 88 });
    const { samples: shops, passes } = result.biomeShops;
    expect(shops).toHaveLength(8);
    expect(shops[0]).toEqual({ key: 'coalmine/shop', different: 0, shelves: 1518, clear: 17913, wallColors: 9 });
    for (const shop of shops) {
      expect(shop.different, shop.key).toBe(0);
      expect(shop.shelves, shop.key).toBeGreaterThan(0);
    }
    expect(passes).toEqual([2, 0, 0].map(composites => ({composites, distinct: true, stable: true})));
    expect(result.materialReuse.shared).toBe(fullPixels);
    expect(result.materialReuse.results).toHaveLength(5);
    for (const scene of result.materialReuse.results)
      expect(scene).toEqual({ isolated: true, layerChanged: true, seeded: true, warm: true, disk: true });
    expect(result.hallWater).toEqual({ material: 160, artwork: 255, composite: 160 });
    expect(result.capsules.map((s: { name: string }) => s.name).sort()).toEqual([
      'altar_snowcastle_capsule', 'altar_snowcave_capsule', 'altar_vault_capsule',
    ]);
    for (const capsule of result.capsules) {
      expect(capsule.air).toBeGreaterThan(5000);
      expect(capsule).toMatchObject({ incorrect: 0, newCacheKey: true, bakeMatches: true });
    }
    expect(result.differentPixels).toBeGreaterThan(0);
    expect(result.roof[3]).toBe(255);
    expect(Math.max(...result.roof.slice(0, 3))).toBeGreaterThan(0);
    expect(result.opening).toBe(0);
    expect(result.edges.buriedSoil).toBe(0);
    expect(result.edges.buriedOchre).toBe(0);
    expect(result.edges.caveRock).toBeGreaterThan(0);
    expect(result.edges.caveBrown).toBeGreaterThan(0);
    expect(result.detail.main).toEqual(result.edges);
    expect(result.detail).toMatchObject({ viewportMatchesTile: true, minifiedMatchesTile: true, reusedAcrossZoom: true, nativeEdgesReady: true });
    for (const probe of result.detail.tileChecks) {
      expect(probe.changed, JSON.stringify(probe)).toBeGreaterThan(0);
      expect(probe.differences, JSON.stringify(probe)).toBe(0);
    }
    for (const phase of ['cold', 'warm', 'disk']) {
      expect(result[phase].entries).toBe(2);
      expect(result[phase].matching).toBe(result[phase].total);
      expect(result[phase].total).toBe(2);
    }
    expect(result).toMatchObject({ coldComposites: 2, warmComposites: 0, diskComposites: 0, shared: true, legacyEntryKept: true });
    const { samples, initialImages, cancelled } = result.orbFloors;
    expect(initialImages).toBe(2);
    expect(cancelled).toBe(true);
    // Lossless native NG+1 bake for this seed. The rock crop is inside the
    // white density mask beneath the steps. The pool crop uses a material ID.
    expect(samples.map((s: any) => s.rock)).toEqual([
      'e6ab737c0b2c34a9e1abd763aa87d99bb584510bbf8ab398a09948421a51da2c',
      '44bb0bd7c6ebb5c3c54420cb80871a2440bc0c2c48de0047d8df087406deb253',
      '3addff449bf886bcdcc12785ab49f1599b14cfd5e97b025cee9f39194e1f832f',
    ]);
    for (const sample of samples) {
      expect(sample).toMatchObject({ biome: 'biome=general@orbroom_02', exposed: 111215, stairs: 31666, artworkErrors: 0,
        pool: 'dd2ca4543a65a14e8cc286919bfdeb6614c121d7c85ddff5d40f34efdc141779' });
      expect(sample.colors).toBeGreaterThan(20);
    }
    console.log('[Shop biome cache]', JSON.stringify({ fullPixels, ...result }));
  } finally { await rm(bundle, { recursive: true, force: true }); }
}, 90000);
