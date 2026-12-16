import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { decodeScenePack } from '../src/telescope/scene-pack';
import { entranceInput, minesEntranceTiles, type EntranceWorld } from '../src/telescope/mines-entrance';
import { readTelescopeAsset } from '../src/telescope/telescope-assets';

vi.mock('../src/telescope/telescope-assets', () => ({ readTelescopeAsset: vi.fn() }));

it('selects the same entrance layers without decoding the original mountain PNGs on the page', async () => {
  const [manifest, compressed, zip] = await Promise.all([
    readFile('build_data/telescope-scenes/manifest.json', 'utf8'),
    readFile('build_data/telescope-scenes/full.bin.gz'),
    readFile('public/data.zip').then(bytes => JSZip.loadAsync(bytes)),
  ]);
  const { data } = decodeScenePack(Uint8Array.from(gunzipSync(compressed)).buffer, JSON.parse(manifest).provenance);
  const reads = vi.mocked(readTelescopeAsset);
  reads.mockImplementation(async name => {
    const file = zip.file(name);
    if (!file) throw new Error('Unrecognized entrance input: ' + name);
    return new Blob([await file.async('arraybuffer')]);
  });
  const world = await generate({ seed: 1064400 });
  const layout = { biomeData: world.biomeData, worldSize: world.W, worldCenter: world.W / 2,
    parallelWorlds: [-1, 0, 1], tileLayers: world.layers, seed: 1064400, dailySeed: false,
    ngPlus: 0, gameMode: 'normal' } as EntranceWorld;
  const tiles = minesEntranceTiles(layout);
  expect(tiles).toHaveLength(12);
  const keys = new Set<string>();
  const fast = await entranceInput(layout, tiles, key => { keys.add(key); return data[key]; });
  expect(keys.size).toBe(9);
  expect(reads).not.toHaveBeenCalled();
  expect(fast?.layers.length).toBeGreaterThan(0);
  const alias = await entranceInput(layout, tiles, key => key === 'mountain/right_stub'
    ? { ...data[key], dir: 'unexpected' } : data[key]);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(reads.mock.calls[0][0]).toBe('data/biome_impl/mountain/right_stub.png');
  const original = await entranceInput(layout, tiles);
  expect(reads.mock.calls.length).toBeGreaterThanOrEqual(9);
  for (const item of [fast, alias]) {
    expect(item?.layers).toStrictEqual(original?.layers);
    expect(item?.pixels).toBe(original?.pixels);
    expect(item?.size).toBe(original?.size);
  }
}, 15000);
