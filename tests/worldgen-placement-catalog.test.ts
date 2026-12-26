import { expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { encodePlacements, placementInput } from '../build_scripts/placement-catalog';
import { telescopeScenesPlugin } from '../build_scripts/vite-telescope-scenes';
import { decodeScenePack, encodeScenePack } from '../src/telescope/scene-pack';
import type { WorkerScenes } from '../src/telescope/worker-scenes';
import { placementCatalog } from '../src/worldgen/placement-catalog';
import defaultPlacement from '../src/worldgen/placement-source';

const io = vi.hoisted(() => ({
  placement: vi.fn<() => Promise<WorkerScenes | undefined>>(),
  unpack: vi.fn<() => Promise<WorkerScenes>>(),
  renderer: vi.fn<() => Promise<WorkerScenes>>(),
}));
vi.mock('virtual:noitamap-scene-assets', () => ({
  provenance: 'revision',
  packs: {
    full: { url: 'full.gz', bytes: 1, scenes: 16, loadPlacement: io.placement },
    approx: { url: 'approx.gz', bytes: 1, scenes: 16 },
  },
}));
vi.mock('../src/telescope/immutable-assets', () => ({
  immutableTelescopeAssets: { fetchBytes: async () => new ArrayBuffer(1) }, revisionedAssetUrl: String,
}));
vi.mock('../src/telescope/scene-input-loader', () => ({ loadSceneAssetOffThread: io.renderer }));
vi.mock('../src/telescope/unpack-scene-inputs', () => ({ unpackSceneInputs: io.unpack }));
vi.mock('../src/opening-workers', () => ({ openingWorker: vi.fn() }));

function fixture(): WorkerScenes {
  const data: WorkerScenes['data'] = {}, spawns: WorkerScenes['spawns'] = {};
  for (let i = 0; i < 16; i++) {
    const biome = 'mine', name = 'scene' + i, key = biome + '/' + name;
    data[key] = {
      key, biome, name, dir: 'tiles', loadGen: 0, imgElement: null, width: 40, height: 2,
      isCosmetic: !!(i & 1), hasAir: !!(i & 2), hasBiomeFill: !!(i & 4), skipEdgeTextures: !!(i & 8),
      visualArt: null, artName: i % 2 ? 'overlay' : null, artMask: i ? new Uint8Array(10) : null,
      backgroundArt: i % 3 ? 'cave' : null, variants: {},
    };
    spawns[key] = i ? [
      { sourceBiome: biome, x: i, y: 0, spawnFunctionIndex: 10 },
      { sourceBiome: biome, x: 0, y: 1, spawnFunctionIndex: 0 },
    ] : [];
  }
  return { version: 1, fullPixels: true, data, spawns };
}

it('preserves ordered scene fields, all flags and spawn order, omitting only the painting mask', () => {
  const bytes = encodeScenePack(fixture(), 'revision');
  const complete = decodeScenePack(Uint8Array.from(bytes).buffer, 'revision');
  const packed = placementInput(gzipSync(bytes), { packedBytes: bytes.length, scenes: 16 }, 'revision')!;
  const actual = placementCatalog(packed);
  for (const scene of Object.values(complete.data)) scene.artMask = null;
  expect(JSON.stringify(actual)).toBe(JSON.stringify(complete));
  expect(actual.data['mine/scene0'].variants).not.toBe(actual.data['mine/scene1'].variants);
  expect(() => placementCatalog('[["__proto__",0,0,0,0,0,0,0,0]]')).toThrow();
  expect(() => placementCatalog('[["scene",0,0,0,0,0,0,0,0,9]]')).toThrow();
});

it('keeps the full pack when input has new metadata or mixed source biomes', () => {
  const scenes = fixture();
  scenes.data['mine/scene1'].variants.winter = true;
  expect(encodePlacements(scenes)).toBeUndefined();
  const mixed = fixture();
  mixed.spawns['mine/scene1'][0].sourceBiome = 'snow';
  expect(encodePlacements(mixed)).toBeUndefined();
  const unknown = fixture();
  unknown.data['mine/scene0'].extra = true;
  expect(encodePlacements(unknown)).toBeUndefined();
  expect(encodePlacements({ ...fixture(), fullPixels: false })).toBeUndefined();
});

it('rejects unverified or mismatched packs before projecting metadata', () => {
  const bytes = encodeScenePack(fixture(), 'revision'), gzip = gzipSync(bytes);
  const pack = { packedBytes: bytes.length, scenes: 16 };
  expect(() => placementInput(gzip, pack, 'stale')).toThrow();
  expect(() => placementInput(gzip, { ...pack, packedBytes: bytes.length + 1 }, 'revision')).toThrow();
  expect(() => placementInput(gzip, { ...pack, scenes: 1 }, 'revision')).toThrow();
});

it('only binds the compact source to the production full scanner inside the placement worker', () => {
  const root = resolve(import.meta.dirname, '..');
  const scanner = resolve(root, 'src/worldgen/full-scanner.ts');
  const pw = resolve(root, 'src/telescope/pw-worker.ts');
  const painter = resolve(root, 'src/telescope/scene-art-worker.ts');
  const plugin = telescopeScenesPlugin(root) as any;
  const binding = (input: string | string[], file = scanner, command = 'build') => {
    plugin.configResolved({ command, isWorker: true });
    plugin.options({ input });
    return plugin.resolveId('./placement-source', file);
  };
  expect(binding(pw)).toBe('\0virtual:noitamap-placement-catalog');
  expect(plugin.enforce).toBe('pre');
  plugin.error = (message: string) => { throw Error(message); };
  const chunk = (id: string) => ({ generator: { type: 'chunk', modules: { [id]: { renderedLength: 41 } } } });
  expect(() => plugin.generateBundle({}, chunk('src/worldgen/placement-source.ts'))).toThrow(/Missing placement/);
  expect(() => plugin.generateBundle({}, chunk('\0virtual:noitamap-placement-catalog'))).not.toThrow();
  expect(binding(painter)).toBeUndefined();
  expect(() => plugin.generateBundle({}, {})).not.toThrow();
  expect(binding([pw, painter])).toBeUndefined();
  expect(binding(pw, scanner, 'serve')).toBeUndefined();
  expect(binding(pw, resolve(root, 'src/worldgen/classic-scanner.ts'))).toBeUndefined();
  expect(defaultPlacement).toBeUndefined();
});

it('coalesces placements separately from paint requests and classic workers', async () => {
  vi.resetModules();
  vi.clearAllMocks();
  const { prepareSceneInputs } = await import('../src/telescope/prepared-scenes');
  const complete = fixture(), classic = { ...fixture(), fullPixels: false };
  const compact = placementCatalog(encodePlacements(complete)!);
  io.placement.mockResolvedValueOnce(compact);
  io.renderer.mockResolvedValueOnce(complete);
  io.unpack.mockResolvedValueOnce(classic);
  const first = prepareSceneInputs(true, true);
  expect(prepareSceneInputs(true, true)).toBe(first);
  expect(await first).toBe(compact);
  expect(io.unpack).not.toHaveBeenCalled();
  expect(await prepareSceneInputs(true)).toBe(complete);
  expect(await prepareSceneInputs(false, true)).toBe(classic);
  expect(io.placement).toHaveBeenCalledTimes(1);
  expect(io.renderer).toHaveBeenCalledTimes(1);
  expect(io.unpack).toHaveBeenCalledTimes(1);
});

it('retries the complete pack after an unavailable, incomplete or rejected placement input', async () => {
  vi.resetModules();
  vi.clearAllMocks();
  const { prepareSceneInputs } = await import('../src/telescope/prepared-scenes');
  const complete = fixture(), incomplete = fixture();
  delete incomplete.spawns['mine/scene1'];
  io.placement.mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(incomplete);
  io.unpack.mockRejectedValueOnce(Error('retry')).mockRejectedValueOnce(Error('retry'))
    .mockResolvedValueOnce(complete);
  await expect(prepareSceneInputs(true, true)).rejects.toThrow('retry');
  await expect(prepareSceneInputs(true, true)).rejects.toThrow('retry');
  expect(await prepareSceneInputs(true, true)).toBe(complete);
  expect(io.placement).toHaveBeenCalledTimes(3);
  expect(io.unpack).toHaveBeenCalledTimes(3);
});
