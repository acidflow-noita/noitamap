import { expect, it, vi } from 'vitest';
import { EntranceBackdrops } from '../src/telescope/entrance-backdrops';
import { backdropCropKey, minesEntranceScenes } from '../src/telescope/mines-entrance';

function grid() {
  const worldSize = 8, worldCenter = 4;
  const pixels = new Uint32Array(worldSize * 48);
  const set = (x: number, y: number, color: number) => { pixels[(y + 14) * worldSize + x + worldCenter] = color; };
  return { set, result: { worldSize, worldCenter, biomeData: { pixels }, parallelWorlds: [0, -1, 1] } };
}

it('restores intersecting mountain Lua stamps in painting order without relying on saved scene lists', () => {
  const { result, set } = grid();
  set(-1, 0, 0xff608080); // Mountain left stub
  set(0, -1, 0xff208080); // Mountain left entrance
  set(1, -1, 0xff204060); // Mountain hall
  set(0, 0, 0xffd57917);  // Mines
  const scenes = minesEntranceScenes(result);
  for (const pw of result.parallelWorlds) {
    const x = pw * result.worldSize * 512;
    const draws = scenes.filter(scene => scene.x === x && scene.y === 0);
    expect(draws.map(s => [s.name, s.width, s.height])).toEqual([
      ['left_entrance_below', 512, 512], ['left_entrance_bottom', 512, 28],
      ['left_stub_edge', 192, 192], ['hall_bottom', 512, 64],
    ]);
    expect(draws.every(scene => scene.variantKey === 'biome=coalmine')).toBe(true);
    const back = minesEntranceScenes(result, true).filter(scene => scene.x === x);
    expect(back.map(scene => [scene.name, scene.width, scene.height])).toEqual([
      ['left_stub_background', 38, 512], ['left_entrance_below_background', 512, 512],
    ]);
    expect(backdropCropKey(back[0])).toBe('mountain/left_stub_background/512,0,38,512');
  }
  expect(scenes).toHaveLength(12);
  set(0, 0, 0xff408080); // The capture already contains this mountain cell.
  expect(minesEntranceScenes(result)).toEqual([]);
  expect(minesEntranceScenes(result, true)).toEqual([]);
});

it('clips by the actual destination biome and preserves the phase of a stamp spanning two chunks', () => {
  const { set, result } = grid();
  set(0, 0, 0xff408080); // Right bottom starts at x=320 and ends at 570.
  set(0, 1, 0xffd56517);
  set(1, 1, 0xffd57917);
  result.parallelWorlds = [0];
  expect(minesEntranceScenes(result).map(({ x, y, width, height, variantKey, entranceOrigin }) =>
    [x, y, width, height, variantKey, entranceOrigin])).toEqual([
    [320, 512, 192, 250, 'biome=coalmine_alt', { x: 320, y: 512 }],
    [512, 512, 58, 250, 'biome=coalmine', { x: 320, y: 512 }],
  ]);
});

it('restores the Mines-sampled tail inside the captured stub and reapplies just its overlapping foreground', () => {
  const { set, result } = grid();
  set(2, -1, 0xff408080); // right_bottom from the mountain above
  set(2, 0, 0xffd57917);
  set(3, 0, 0xffe08080); // right_stub in the retained neighbor
  const scenes = minesEntranceScenes(result);
  for (const pw of result.parallelWorlds) {
    const offset = pw * result.worldSize * 512;
    expect(scenes.filter(s => s.x === 1536 + offset).map(s => [s.name, s.width, s.height, s.entranceOrigin!.x - offset]))
      .toEqual([['right_bottom', 58, 250, 1344], ['right_stub', 58, 240, 1498]]);
  }
  set(2, 0, 0xff438080);
  expect(minesEntranceScenes(result)).toEqual([]);
});

it('decodes identical opening crops once even for different parallel worlds and only closes retired leases', async () => {
  const { result, set } = grid();
  set(-1, 0, 0xff608080);
  set(0, 0, 0xffd57917);
  const pieces = minesEntranceScenes(result, true);
  const read = vi.fn(async (scene: typeof pieces[number]) =>
    ({ width: scene.width, height: scene.height, close: vi.fn() } as unknown as ImageBitmap));
  const cache = new EntranceBackdrops(read);
  cache.prime(result.worldSize, result.worldCenter, result.biomeData.pixels);
  const leases = await Promise.all(pieces.map(piece => cache.acquire(piece)));
  expect(read).toHaveBeenCalledTimes(new Set(pieces.map(backdropCropKey)).size);
  expect(leases.every(lease => !!lease?.bitmap)).toBe(true);
  cache.clear();
  for (const lease of leases) expect(lease!.bitmap.close).not.toHaveBeenCalled();
  for (const lease of leases) lease!.release();
  for (const lease of leases) expect(lease!.bitmap.close).toHaveBeenCalledOnce();
});

it('discards late results and retries an optional decode failure through the live crop', async () => {
  const { result, set } = grid();
  set(-1, 0, 0xff608080);
  set(0, 0, 0xffd57917);
  const piece = minesEntranceScenes(result, true)[0];
  let finish!: (value: ImageBitmap) => void;
  const late = { width: piece.width, height: piece.height, close: vi.fn() } as unknown as ImageBitmap;
  const cache = new EntranceBackdrops(() => new Promise(resolve => { finish = resolve; }));
  const waiting = cache.acquire(piece);
  cache.clear();
  finish(late);
  expect(await waiting).toBeUndefined();
  expect(late.close).toHaveBeenCalledOnce();
  const another = { ...late, close: vi.fn() };
  const read = vi.fn().mockRejectedValueOnce(new Error('decode')).mockResolvedValue(another);
  const active = new EntranceBackdrops(read);
  active.prime(result.worldSize, result.worldCenter, result.biomeData.pixels);
  const next = await active.acquire(piece);
  expect(next?.bitmap).toBe(another);
  next!.release(); active.clear();
});
