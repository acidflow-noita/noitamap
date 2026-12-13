import { expect, it, vi } from 'vitest';
import { installPreparedScenes } from '../src/telescope/prepared-scenes';

vi.mock('virtual:noitamap-scene-assets', () => ({
  packs: { full: { url: 'full.gz', bytes: 1, scenes: 1 } }, provenance: 'test',
}));
vi.mock('../src/telescope/immutable-assets', () => ({
  immutableTelescopeAssets: { fetchBytes: async () => new ArrayBuffer(1) },
}));
vi.mock('../src/telescope/unpack-scene-inputs', () => ({
  unpackSceneInputs: async () => ({
    version: 1, fullPixels: true, data: { altar: { width: 40 } }, spawns: { altar: [{ x: 3 }] },
  }),
}));

it('installs scene positions in a generator worker without loading any drawing textures', async () => {
  const library = {
    injectPixelSceneData: vi.fn(), injectPixelSceneSpawnData: vi.fn(), initPixelSceneTextures: vi.fn(),
  };
  await installPreparedScenes(library, true, true);
  expect(library.injectPixelSceneData).toHaveBeenCalledExactlyOnceWith({ altar: { width: 40 } });
  expect(library.injectPixelSceneSpawnData).toHaveBeenCalledExactlyOnceWith({ altar: [{ x: 3 }] });
  expect(library.initPixelSceneTextures).not.toHaveBeenCalled();
});
