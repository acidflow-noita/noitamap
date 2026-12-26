import { expect, it, vi } from 'vitest';
import { packWorkerLayout, unpackWorkerLayout, type FillBatch } from '../src/telescope/worker-layout';
import { generateFullTiles, generateClassicTiles } from '../src/worldgen/tile-layout';

vi.mock('../src/telescope/template-inputs', () => ({ preparedTemplate: vi.fn() }));

it('writes identical packed fills and path order without constructing a record per cell', async () => {
  const pixels = Uint32Array.from({ length: 70 * 48 }, (_, i) => i === 56 || i === 227 ? 2 : i % 4 ? 1 : 3);
  const config = {
    wall: { color: 1, enabled: true, fillMaterial: 'rock_static' },
    cave: { color: 2, enabled: true, wangFile: 'static', wangData: {
      data: Uint8Array.of(1, 2, 3, 255), width: 1, height: 1,
    } },
    sand: { color: 3, enabled: true, fillMaterial: 'sand' },
    absent: { color: 4, enabled: true, fillMaterial: 'empty' },
    scene: { color: 1, enabled: true, fillMaterial: 'empty', sceneOnly: true },
  };
  const args = [pixels, 70, 48, config, 983121, 0, 0, 'normal', null] as const;
  const fills: FillBatch[] = [];
  const raw = await generateFullTiles(...args);
  const lean = await generateFullTiles(...args, fills);
  expect(fills.map(f => [f.biome, f.after])).toEqual([['wall', 0], ['sand', 2]]);
  expect(lean).toHaveLength(2);
  const before = packWorkerLayout(raw)!;
  const after = packWorkerLayout(lean, fills)!;
  expect(after.fills.types).toEqual(before.fills.types);
  expect(Buffer.from(after.fills.entries.buffer).equals(Buffer.from(before.fills.entries.buffer))).toBe(true);
  expect(after.layers).toStrictEqual(before.layers);
  const restored = unpackWorkerLayout(after.layers, after.fills)!;
  expect(restored).toHaveLength(raw.length);
  for (const i of [0, 4, 5, 51, 73, 137, 538, 1550, 3358, 3359]) expect(restored[i]).toStrictEqual(raw[i]);
  const classic: FillBatch[] = [];
  expect(await generateClassicTiles(...args, classic)).toStrictEqual(lean);
  expect(classic).toEqual([]);
});
