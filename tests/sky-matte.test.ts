import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";
import { SkyMatte } from "../src/sky/matte";

function load(name: string) {
  return Uint8Array.from(
    gunzipSync(readFileSync(new URL("../src/sky/" + name, import.meta.url))),
  ).buffer;
}
function fixture() {
  const fine = vi.fn(async () => load("regular-matte-fine.bin"));
  return { fine, matte: new SkyMatte(load("regular-matte.bin"), fine) };
}

it("shares a failed silhouette download across tiles and recovers when it is available", async () => {
  const { matte, fine } = fixture();
  fine.mockRejectedValueOnce(new Error("offline"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(100);
  const rect = { x: -6144, y: -5632, width: 1536, height: 1024, step: 2 };
  try {
    await expect(matte.raster(rect)).rejects.toThrow("offline");
    await expect(matte.raster(rect)).rejects.toThrow("offline");
    expect(fine).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(1101);
    expect(await matte.raster(rect)).toBeInstanceOf(Uint8Array);
    expect(fine).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});

it("uses the small overview mask until the first detailed silhouette is visible", async () => {
  const { matte, fine } = fixture();
  const rect = { x: -6144, y: -5632, width: 96, height: 64, step: 16 };
  const overview = await matte.raster(rect);
  expect(overview?.some((a) => a > 0 && a < 255)).toBe(true);
  expect(fine).not.toHaveBeenCalled();
  const detail = await matte.raster({
    ...rect,
    width: 1536,
    height: 1024,
    step: 1,
  });
  expect(fine).toHaveBeenCalledOnce();
  for (let y = 0; y < rect.height; y++)
    for (let x = 0; x < rect.width; x++) {
      let coverage = 0;
      for (let j = 0; j < 16; j++)
        for (let i = 0; i < 16; i++)
          coverage += detail![(16 * y + j) * 1536 + 16 * x + i];
      if (overview![y * rect.width + x] !== Math.round(coverage / 256))
        throw Error("Mismatched temple coverage at " + [x, y]);
    }
});

it("opens the high Hills strip, temple windows and air around Minä while preserving rock and room backing", async () => {
  const { matte } = fixture();
  async function coverage(x: number, y: number) {
    return (
      (await matte.raster({ x, y, width: 1, height: 1, step: 1 }))?.[0] ?? 0
    );
  }
  for (const dx of [-35840, 0, 35840]) {
    expect(await coverage(dx + 13056, -5376)).toBe(255);
    expect(await coverage(dx + 13056, -8192)).toBe(255);
    expect(await coverage(dx - 5152, -5312)).toBe(255);
    expect(await coverage(dx - 5664, -5056)).toBe(0);
  }
  expect(await coverage(216, -92)).toBe(255);
  expect(await coverage(1050, 150)).toBe(0);
});

it("keeps native sky continuous through window frames, grass and captured props", async () => {
  const { matte } = fixture();
  for (const [x, y] of [
    [-2095, -4523], [-2049, -4523], [-2048, -4523], [-2016, -4523], // Potion temple window crosses a DZI edge.
    [-5165, -5230], [-5154, -5230], [2752, -4991], [2799, -4991], [6946, -4879],
    [2719, -4985], [-5706, -5366], [-28928, -4866], [38569, -4985], [14328, -5], // Enclosed gaps at native scale.
  ]) {
    expect((await matte.raster({ x, y, width: 1, height: 1, step: 1 }))?.[0], String([x, y])).toBe(255);
  }
  for (const [x, y] of [[-1952, -4768], [2688, -4640], [6965, -4878]]) {
    expect((await matte.raster({ x, y, width: 1, height: 1, step: 1 }))?.[0] ?? 0, String([x, y])).toBe(0);
  }
});

it.each(['ng-plus', 'nightmare'])('matches the %s overview across all three captured worlds', async mode => {
  const { skyOverviewRect: rect } = await import('../src/sky/overview');
  const packed = new Uint8Array(load(mode + '-sky-overview.bin'));
  const fine = vi.fn(async () => load(mode + '-matte-fine.bin'));
  const matte = new SkyMatte(load(mode + '-matte.bin'), fine);
  const alpha = await matte.raster(rect);
  expect(alpha).toBeTruthy();
  expect(packed.length).toBe(rect.width * rect.height * 4);
  expect(Buffer.from(packed.filter((_, i) => i % 4 === 3)).equals(Buffer.from(alpha!))).toBe(true);
  expect(fine).not.toHaveBeenCalled();
  expect(await matte.raster({ x: 0, y: 30000, width: 1, height: 1, step: 1 })).toBeNull();
});
