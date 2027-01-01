import { expect, it, vi } from "vitest";
import { readFileSync } from 'node:fs';
import { createScenePrefetch } from "../src/telescope/scene-prefetch";
import { questMoonEffect } from "../src/telescope/quest-moon";
import { biomeShopVisualPath } from "../src/telescope/terrain-policy";
import { isHourglassCavern, isSkyOrHellRoom } from '../src/telescope/terrain-metadata';

it('gates the actual bridge prefetch loop before every missing scene and resumes missing work later', async () => {
  // Exercise the production loop without importing the full map UI/generator.
  const source = readFileSync('src/telescope/telescope-osd-bridge.ts', 'utf8');
  const start = source.indexOf('export const prefetchAllSceneBitmaps =');
  const end = source.indexOf('\n});', start) + 4;
  expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
  const cached = new Set<string>(), close = vi.fn();
  const composite = vi.fn(async () => ({ bitmap: { close }, blob: new Blob(['image']), width: 2, height: 2 }));
  const prepared = new Blob(['packed'], { type: 'image/png' });
  const saved = new Map<string, Blob>();
  const getScenePngIndex = vi.fn(async () => ({}));
  const openPreparedArt = vi.fn(async ({ key }: { key: string }) =>
    key === 'two' ? { bitmap: { close }, blob: prepared } : undefined);
  const dependencies = {
    createScenePrefetch, questMoonEffect, biomeShopVisualPath, isSkyOrHellRoom, isHourglassCavern,
    exitCapsuleBackgrounds: new Map([['snowcave/altar_snowcave_capsule', null]]),
    sceneTexturePeriod: (key: string) => key === 'textured' ? [64, 64] : undefined,
    getAllPixelSceneKeys: () => ['one', 'textured', 'general/the_end_shop', 'coalmine/shop', 'crypt/shop_b', 'general/moon',
      'the_sky/mining', 'the_end/mining', 'the_sky/cathedral', 'the_end/cathedral',
      'snowcastle/side_cavern_left', 'snowcastle/side_cavern_right',
      'two', 'snowcave/altar_snowcave_capsule', 'three', 'ignored/room', 'mine/fixed', 'mine/alias'],
    carvedRoomBiome: () => null, isWaterCaveLayout: () => false,
    getCachedSceneBitmapKeys: async () => cached, getScenePngIndex,
    pixelSceneConfig: { enabled: true, skipNames: new Set(['fixed']), skipBiomes: new Set(['ignored']) },
    openPreparedArt,
    preparedSceneArt: ({ key }: { key: string }) => key === 'one' ? undefined : { key, width: 2, height: 2 },
    getPixelSceneData: (key: string) => ({ width: 2, height: 2, name: key === 'mine/alias' ? 'fixed' : undefined }),
    compositeSceneBitmap: composite,
    cacheSceneBitmap: async (key: string, blob: Blob) => { cached.add(key); saved.set(key, blob); },
    console: { log() {}, warn: vi.fn() },
  };
  const prefetch = new Function(...Object.keys(dependencies),
    source.slice(start, end).replace(/^export /, '') + '; return prefetchAllSceneBitmaps;')(...Object.values(dependencies));
  let current = true;
  const grants: Array<(ready: boolean) => void> = [];
  const first = prefetch(() => current, () => new Promise<boolean>(done => grants.push(done)));
  await vi.waitFor(() => expect(grants).toHaveLength(1));
  expect(composite).not.toHaveBeenCalled();
  grants[0](true);
  await vi.waitFor(() => expect(grants).toHaveLength(2));
  expect([...cached]).toEqual(['one']); expect(close).toHaveBeenCalledOnce();
  const nextGate = vi.fn(async () => true);
  const second = prefetch(() => true, nextGate);
  current = false; grants[1](false);
  await Promise.all([first, second]);
  expect(composite.mock.calls.map(call => (call as unknown[])[0])).toEqual(['one', 'three']);
  expect(openPreparedArt).toHaveBeenCalledTimes(2);
  expect(saved.get('two')).toBe(prepared);
  expect(saved.get('three')).not.toBe(prepared);
  expect([...cached]).toEqual(['one', 'two', 'three']);
  expect(nextGate).toHaveBeenCalledTimes(2);
  expect(close).toHaveBeenCalledTimes(3);
  cached.clear();
  dependencies.pixelSceneConfig.enabled = false;
  await prefetch(() => true, nextGate);
  expect(cached.size).toBe(0);
  expect(nextGate).toHaveBeenCalledTimes(2);
});

it("retries after an empty pre-initialization scene table", async () => {
  let keys: string[] = [];
  const cached = new Set<string>();
  const run = vi.fn(async () => {
    for (const key of keys) cached.add(key);
  });
  const prefetch = createScenePrefetch(run);
  await prefetch();
  keys = ["watercave", "coalmine"];
  await prefetch();
  expect(run).toHaveBeenCalledTimes(2);
  expect([...cached]).toEqual(keys);
});

it("finishes missing work for a new view after its joined obsolete pass stops", async () => {
  const cached = new Set<string>(),
    keys = ["one", "two", "three"];
  let current = true,
    release!: () => void,
    active = 0,
    maximum = 0;
  const old = new Promise<void>((done) => {
    release = done;
  });
  const run = vi.fn(async (isCurrent: () => boolean) => {
    active++;
    maximum = Math.max(maximum, active);
    try {
      for (const key of keys) {
        if (!isCurrent()) break;
        if (cached.has(key)) continue;
        cached.add(key);
        if (key === "one") await old;
      }
    } finally {
      active--;
    }
  });
  const prefetch = createScenePrefetch(run);
  const first = prefetch(() => current);
  await vi.waitFor(() => expect(cached.has("one")).toBe(true));
  const second = prefetch(() => true);
  current = false;
  release();
  await Promise.all([first, second]);
  expect([...cached]).toEqual(keys);
  expect(run).toHaveBeenCalledTimes(2);
  expect(maximum).toBe(1);
});

it("does not restart a waiting caller which also became obsolete", async () => {
  let release!: () => void,
    current = true;
  const run = vi.fn(
    () =>
      new Promise<void>((done) => {
        release = done;
      }),
  );
  const prefetch = createScenePrefetch(run),
    first = prefetch();
  await Promise.resolve();
  const second = prefetch(() => current);
  current = false;
  release();
  await Promise.all([first, second]);
  expect(run).toHaveBeenCalledOnce();
});

it('reserves warm plain misses for the canonical painter and keeps packed, memory and scoped lookups', async () => {
  const { ScriptTarget, transpileModule } = await import('typescript');
  const source = readFileSync('src/telescope/telescope-osd-bridge.ts', 'utf8');
  const start = source.indexOf('export function prepareWorldArtwork(');
  const end = source.indexOf('function prepareEntrance(', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const js = transpileModule(source.slice(start, end).replace(/^export /, ''),
    { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
  const release = vi.fn(), paint = vi.fn(), open = vi.fn(async () => undefined);
  const read = vi.fn(async (_keys: string[]) => new Map());
  const plans = new WeakMap<object, { jobs: Map<string, Promise<void> | null> }>();
  const deps = {
    pixelSceneConfig: { enabled: true }, sceneArtists: () => ({ paint }),
    pendingEntrances: new WeakMap(), cacheSceneBitmap: vi.fn(),
    renderableScenes: ({ pixelScenesByPW }: any) => pixelScenesByPW.batch,
    isRepeatedTempleTemplate: () => false, isSkyOrHellRoom, pendingArtwork: plans, batches: new WeakMap(),
    capturedGoldRepairs: () => [], batchConfig: () => '', separateArtKey: (scene: any) => scene.render ?? scene.key,
    liveSceneBitmaps: { acquire: (key: string) => key === 'resident' ? { release } : undefined },
    carvedRoomBiome: () => null, biomeShopVisualPath, isWaterCaveLayout: () => false, GOLD_ROOM_REPAIR_KEY: 'repair',
    sceneTexturePeriod: () => undefined,
    preparedSceneArt: ({ key }: any) => key === 'packed' ? {} : undefined, openPreparedArt: open,
    prepareAssetJobs: (jobs: any[], run: (job: any) => Promise<void>) => Promise.all(jobs.map(run)),
    getCachedSceneBitmapsBulk: read,
  };
  const prepare = new Function(...Object.keys(deps), js + ';return prepareWorldArtwork;')(...Object.values(deps));
  const warm: unknown[] = [], cold: unknown[] = [];
  const rooms = [{ key: 'plain' }, { key: 'scoped', render: 'scoped|position' }, { key: 'packed' },
    { key: 'resident' }, { key: 'tank', render: 'tank|f0bbee=1', variantKey: 'f0bbee=1' }];
  prepare(warm, rooms, 7, () => true, true);
  prepare(warm, [{ key: 'plain' }], 7, () => true, true);
  expect(plans.get(warm)?.jobs.get('plain')).toBeNull();
  expect(plans.get(warm)?.jobs.get('tank|f0bbee=1')).toBeNull();
  expect(paint).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  expect(read.mock.calls).toEqual([[['scoped|position']]]);
  prepare(cold, rooms, 8, () => true);
  expect(read).toHaveBeenLastCalledWith(['plain', 'scoped|position']);
  await Promise.all([...plans.get(warm)!.jobs.values(), ...plans.get(cold)!.jobs.values()]);
});
