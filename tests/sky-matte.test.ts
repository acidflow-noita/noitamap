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
