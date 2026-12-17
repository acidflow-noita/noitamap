import { readFileSync } from 'node:fs';
import { decode } from 'fast-png';
import { expect, it } from 'vitest';
import { eyeMessages, withEyeMessages } from '../src/telescope/eye-messages';
import { eyePixels } from '../src/telescope/eye-art';
import { hydrateBakedGeneration, type BakedGenerationFile } from '../src/telescope/baked-generation';
import { projectMarkerGroup } from '../src/telescope/marker-projection';

function world(seed: number, suffix = '') {
  const png = decode(readFileSync('lib/noita-telescope-vm/data/biome_maps/biome_map' + suffix + '.png'));
  const pixels = new Uint32Array(png.width * png.height);
  for (let i = 0; i < pixels.length; i++) {
    const offset = i * png.channels;
    pixels[i] = 0xff000000 | png.data[offset] << 16 | png.data[offset + 1] << 8 | png.data[offset + 2];
  }
  return { seed, gameMode: 'normal', worldSize: png.width, parallelWorlds: [-1, 0, 1], biomeData: { pixels } };
}

it('matches Binoculars seed 155 and all nine masks at the native six-pixel line spacing', () => {
  const { east, west } = eyeMessages(world(155));
  expect(east.map(({ x, y }) => [x, y])).toEqual([
    [23088, 7232], [17968, 2112], [19504, 1088], [21552, -3520], [40496, 12352],
  ]);
  expect(west.map(({ x, y }) => [x, y])).toEqual(east.slice(0, 4).map(({ x, y }) => [x - 71680, y]));
  for (const { code, width, height } of [...east, ...west]) {
    const sheet = decode(readFileSync('public/data/secret_messages/eye_message_' + code + '.png'));
    const pixels = eyePixels(code)!;
    expect(pixels.width).toBe(width);
    expect(pixels.height).toBe(height);
    const expected = Buffer.alloc(width * height * 4);
    for (let y = 0; y < sheet.height; ++y) for (let x = 0; x < sheet.width; ++x) {
      if (!sheet.data[(y * sheet.width + x) * 4 + 3]) continue;
      const top = y - Math.floor(y / 7);
      expected.writeUInt32LE(0xff0a0b0d, (top * width + x) * 4);
    }
    expect(expected.equals(new Uint8Array(pixels.data.buffer))).toBe(true);
  }
});

it('initializes the generator with an unsigned XOR and halves values at the signed limit', () => {
  for (const bits of [0x7fffffff, 0x80000001, 0xfaa121ef]) {
    const seed = (bits ^ 0xe4bc7e0) >>> 0;
    const half = (bits >>> 1) ^ 0xe4bc7e0;
    expect(eyeMessages(world(seed))).toEqual(eyeMessages(world(half)));
  }
});

it('uses NG+ spacing and tests the actual generated cells', () => {
  const map = world(1, '_newgame_plus');
  const { east, west } = eyeMessages(map);
  expect(east[0]).toMatchObject({ x: 16432, y: 6208 });
  expect(west[0].x).toBe(east[0].x - 65536);
  map.biomeData.pixels[26 * 64] = 0xffd57917;
  expect(eyeMessages(map).east[0]).toMatchObject({ code: 'E1', x: 35376, y: 11840 });
  map.biomeData.pixels.fill(0);
  expect(eyeMessages(map)).toEqual({ east: [], west: [] });
});

it('limits messages to the selected first parallel worlds and groups collisions per side', () => {
  const map = world(129);
  expect(eyeMessages({ ...map, parallelWorlds: [-2, 0, 2] })).toEqual({ east: [], west: [] });
  expect(eyeMessages({ ...map, gameMode: 'nightmare' })).toEqual({ east: [], west: [] });
  const { east, west } = eyeMessages(map);
  expect(east).toHaveLength(4);
  expect(east[0]).toMatchObject({ name: 'Eye Message E1, E5', x: 44080, y: 15936 });
  expect(west[0].name).toBe('Eye Message W1');
  expect(eyeMessages({ ...map, seed: 239847392, parallelWorlds: [-1] })).toMatchObject({
    east: [], west: [{ name: 'Eye Message W1, W2, W3, W4' }],
  });
});

it('repairs old Daily metadata without duplicating existing entries or moving old links', async () => {
  const map = world(155);
  const result = hydrateBakedGeneration([{ ...map, worldCenter: 35, ngPlus: 0, isNGP: false,
    biomeDataPixels: Buffer.from(map.biomeData.pixels.buffer).toString('base64'), biomeDataW: 70, biomeDataH: 48,
    poisByPW: { '0,0': [], '-1,0': [], '1,0': [{ type: 'item', item: 'heart', id: 'original', x: 0, y: 1 }] },
    pixelScenesByPW: { '0,0': [], '-1,0': [], '1,0': [] },
  } as unknown as BakedGenerationFile], true);
  expect(result.eyes?.east).toHaveLength(5);
  expect(result.poisByPW['1,0'][0].id).toBe('original');
  expect(withEyeMessages(result).poisByPW).toStrictEqual(result.poisByPW);
  const targets = await projectMarkerGroup(result.poisByPW['1,0'], 1, 35, {}, true);
  expect(targets).toHaveLength(5);
  expect(targets[0]).toMatchObject({ osdX: 23088 + 473 / 2, osdY: 7232 + 49 / 2, w: 473, h: 49, spriteKey: '' });
});
