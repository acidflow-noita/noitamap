import { describe, expect, it } from "vitest";
import {
  createStaticTerrainMask,
  prepareStaticSceneBits,
  staticSceneBits,
} from "../src/telescope/static-terrain-mask";
describe("authored static scene mask", () => {
  it("clips packed rows and overlapping RGBA views for each plane and their union", () => {
    for (let width = 1; width <= 17; width++) {
      const masks = [-8, -2, 4].map((x, i) => {
        const size = Math.ceil(width * 11 / 8);
        return { x, y: -i - 2, width, height: 11,
          bits: Uint8Array.from({ length: size }, (_, n) => n * 53 + 157 * i),
          airBits: i ? Uint8Array.from({ length: size }, (_, n) => 255 - n * 101) : undefined };
      });
      const mask = createStaticTerrainMask(masks);
      for (const mode of [true, false, "both"] as const) for (const offset of [1, 4]) {
        const data = new Uint8ClampedArray(13 * 9 * 4 + 12).fill(241);
        const expected = data.slice();
        for (let row = 0; row < 9; row++) for (let col = 0; col < 13; col++) {
          for (const m of masks) {
            const u = col - 4 - m.x, v = row - 1 - m.y;
            if (u < 0 || u >= width || v < 0 || v >= m.height) continue;
            const bit = v * width + u;
            const material = mode === true ? 0 : m.bits[bit >> 3];
            const air = mode === false ? 0 : m.airBits?.[bit >> 3] ?? 0;
            if (!((material | air) & (1 << (bit & 7)))) continue;
            const p = (row * 13 + col) * 4 + offset;
            expected.fill(0, p, p + 4);
          }
        }
        mask.clear(data.subarray(offset, offset + 13 * 9 * 4), -4, -1, 13, 9, mode);
        expect(data).toEqual(expected);
      }
    }
  });

  it('yields between blocks without losing material or FORCE AIR at a block boundary', async () => {
    const data = new Uint8Array(32771 * 4);
    data.set([0, 0, 66, 255, 6, 5, 4, 255, 1, 2, 3, 255, 0, 0, 66, 0], 32767 * 4);
    const accepts = (rgb: number) => rgb === 0x060504;
    let resume!: () => void, passes = 0;
    const masks = prepareStaticSceneBits(data, accepts, () => ++passes === 2
      ? new Promise<void>(resolve => { resume = resolve; }) : undefined);
    expect(passes).toBe(2);
    resume();
    const { bits, airBits } = await masks;
    expect(bits.slice(-2)).toEqual(new Uint8Array([0, 1]));
    expect(airBits.slice(-2)).toEqual(new Uint8Array([128, 0]));
  });

  it("preserves material and force-air but not untouched pixels or the entire bbox", () => {
    const data = new Uint8Array([
      0, 0, 0, 0, 255, 255, 255, 255, 0, 0, 66, 255, 0, 0, 0, 255,
    ]);
    const mask = createStaticTerrainMask([
      {
        x: -1536,
        y: 984,
        width: 4,
        height: 1,
        bits: staticSceneBits(data),
        airBits: staticSceneBits(data, true),
      },
    ]);
    expect([-1536, -1535, -1534, -1533].map((x) => mask.at(x, 984))).toEqual([
      false,
      true,
      false,
      false,
    ]);
    expect(mask.at(-1534, 983)).toBe(false);
    const pixels = new Uint8ClampedArray(16).fill(127);
    mask.clear(pixels, -1536, 984, 4, 1);
    expect(Array.from(pixels)).toEqual([
      127, 127, 127, 127, 0, 0, 0, 0, 127, 127, 127, 127, 127, 127, 127, 127,
    ]);
  });
  it("protects an altar above y=1024 with identical results across a tile seam", () => {
    const data = new Uint8Array(4 * 80).fill(255);
    const mask = createStaticTerrainMask([
      {
        x: 0,
        y: 984,
        width: 1,
        height: 80,
        bits: staticSceneBits(data),
        airBits: staticSceneBits(data, true),
      },
    ]);
    const full = new Uint8ClampedArray(4 * 1024).fill(255),
      split = full.slice();
    mask.clear(full, 0, 512, 1, 1024);
    mask.clear(split.subarray(0, 512 * 4), 0, 512, 1, 512);
    mask.clear(split.subarray(512 * 4), 0, 1024, 1, 512);
    expect(split).toEqual(full);
    expect(full[(983 - 512) * 4 + 3]).toBe(255);
    expect(full[(984 - 512) * 4 + 3]).toBe(0);
    expect(full[(1064 - 512) * 4 + 3]).toBe(255);
  });
});
it("does not turn static-scene force-air into a black hole over a dynamic backdrop", () => {
  const raw = new Uint8Array([0, 0, 66, 255]);
  const mask = createStaticTerrainMask([
    {
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      bits: staticSceneBits(raw),
      airBits: staticSceneBits(raw, true),
    },
  ]);
  const terrain = new Uint8ClampedArray([80, 70, 40, 255]);
  mask.clear(terrain, 0, 0, 1, 1, true);
  expect(Array.from(terrain)).toEqual([0, 0, 0, 0]);
  // The normal backdrop composite runs between erasing cells and preserving
  // static material art. FORCE AIR must not erase that replacement backdrop.
  terrain.set([12, 13, 14, 255]);
  mask.clear(terrain, 0, 0, 1, 1);
  expect(Array.from(terrain)).toEqual([12, 13, 14, 255]);
});
