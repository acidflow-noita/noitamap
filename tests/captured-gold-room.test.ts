import { expect, it } from 'vitest';
import { capturedGoldRepairPixels } from '../src/telescope/captured-gold-room';

it('repairs exactly the old gold mask and twenty-pixel diagonal stamps at each world phase', () => {
  const data = Uint8ClampedArray.from({ length: 48 * 45 * 4 }, (_, i) => (i * 23 + (i >>> 6)) & 255);
  const texture = { data, width: 48, height: 45 };
  const width = 105, height = 93;
  const imgElement = new Uint8Array(width * height * 4);
  const raw = { width, height, imgElement };
  const sources = [[0, 0], [19, 20], [61, 4], [1, 90], [104, 92], [50, 60]];
  for (const [x, y] of sources) imgElement.set([0, 1, 0, 23], (y * width + x) * 4);
  imgElement.set([255, 231, 1, 0], (40 * width + 99) * 4);
  imgElement.set([0, 0, 0, 255], (64 * width + 3) * 4);
  for (const x of [-3122 - 35840, -3122, -3122 + 35840]) {
    const scene = { x, y: -20, width: width + 40, height: height + 40 };
    const expected = new Uint8ClampedArray(scene.width * scene.height * 4);
    for (const [sx, sy] of sources) {
      for (let j = sy; j <= sy + 40; j++) for (let i = sx; i <= sx + 40; i++) {
        const tx = ((x + i) % 48 + 48) % 48, ty = (scene.y + j + 45) % 45;
        const offset = (ty * 48 + tx) * 4;
        expected.set(data.subarray(offset, offset + 4), (j * scene.width + i) * 4);
      }
    }
    const drawn = capturedGoldRepairPixels(raw, texture, scene);
    expect(drawn.length).toBe(expected.length);
    expect(drawn.every((value, i) => value === expected[i])).toBe(true);
  }
});

it('rejects a scene with incorrect padding before painting', () => {
  const pixels = new Uint8ClampedArray(4);
  expect(() => capturedGoldRepairPixels({ imgElement: pixels, width: 1, height: 1 },
    { width: 1, height: 1, data: pixels }, { width: 41, height: 40, x: 0, y: 0 }))
    .toThrow('dimensions changed');
});
