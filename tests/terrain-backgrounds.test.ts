import { encode } from 'fast-png';
import { expect, it, vi } from 'vitest';
import { loadTerrainBackgrounds } from '../src/telescope/terrain-backgrounds';
import { BIOME_BACKGROUND_MAP } from '../src/telescope/terrain-policy';

const getZip = vi.hoisted(() => vi.fn());
vi.mock('../src/data-archive', () => ({ getZip }));

it('starts independent textures together, shares aliases and retries only a failed texture', async () => {
  const shared = BIOME_BACKGROUND_MAP.liquidcave;
  const mine = BIOME_BACKGROUND_MAP.coalmine;
  expect(BIOME_BACKGROUND_MAP.winter_caves).toBe(shared);
  const pixel = new Uint8Array([34, 56, 78, 255]);
  const png = new Uint8Array(encode({ width: 1, height: 1, channels: 4, data: pixel })).buffer;
  let release!: () => void;
  const firstPage = new Promise<void>(resolve => { release = resolve; });
  let retry = false;
  const read = vi.fn(async (path: string) => {
    if (path === shared && !retry) {
      await firstPage;
      throw new Error('Page unavailable');
    }
    return png;
  });
  getZip.mockResolvedValue({ file: (path: string) => ({ async: () => read(path) }) });
  const names = ['liquidcave', 'coalmine', 'winter_caves', 'coalmine', 'sky'];
  const failed = expect(loadTerrainBackgrounds(names)).rejects.toThrow('Page unavailable');
  try {
    await vi.waitFor(() => expect(read.mock.calls).toEqual([[shared], [mine]]));
  } finally {
    release();
    await failed;
  }
  retry = true;
  const backgrounds = await loadTerrainBackgrounds(names);
  expect(read.mock.calls).toEqual([[shared], [mine], [shared]]);
  expect([...backgrounds.keys()]).toEqual(['liquidcave', 'coalmine', 'winter_caves']);
  expect(backgrounds.get('liquidcave')).toBe(backgrounds.get('winter_caves'));
  expect([...backgrounds.get('coalmine')!.data]).toEqual([...pixel]);
});
