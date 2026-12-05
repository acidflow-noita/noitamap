import { it, expect } from "vitest";
import { cacheMaterialAt } from "../src/telescope/material-cache";

it("fills a row across negative block boundaries and preserves neighboring output", () => {
  const sample = (x: number, y: number) => ((x + y) % 17 + 17) % 17 - 3;
  const cache = cacheMaterialAt(sample);
  for (let x = -135; x < 130; x += 2) cache.materialAt(x, -1);
  const buffer = new Int16Array(269).fill(-30000);
  cache.writeRow(-135, -1, buffer, 2, 265);
  expect([...buffer.slice(2, -2)]).toEqual(Array.from({ length: 265 }, (_, i) => sample(i - 135, -1)));
  expect([...buffer.slice(0, 2), ...buffer.slice(-2)]).toEqual([-30000, -30000, -30000, -30000]);
  expect(cache.stats).toEqual({ resolved: 265, reused: 133 });
  cache.writeRow(0, 0, buffer, 8, 0);
  expect(cache.materialAt(-129, -1)).toBe(sample(-129, -1));
  expect(cache.stats.reused).toBe(134);
});
it("shares final material IDs with edge work without recomputing pixels", () => {
  let reads = 0;
  const cache = cacheMaterialAt((x, y) => {
    reads++;
    return ((x + y) % 3 + 3) % 3;
  });
  for (let pass = 0; pass < 2; pass++)
    for (let y = -12; y < 160; y++)
      for (let x = -14; x < 175; x++)
        expect(cache.materialAt(x, y)).toBe(((x + y) % 3 + 3) % 3);
  expect(reads).toBe(172 * 189);
  expect(cache.stats.reused).toBe(reads);
});
it("bounds storage without conflating negative, far-away, or air/unresolved values", () => {
  const cache = cacheMaterialAt((x, y) => (x < 0 ? -1 : y < 0 ? 0 : 5), 1);
  expect(cache.materialAt(-1, 0)).toBe(-1);
  expect(cache.materialAt(0, -1)).toBe(0);
  expect(cache.materialAt(0, 0)).toBe(5);
  expect(cache.materialAt(-1, 0)).toBe(-1);
  expect(cache.stats.resolved).toBe(4);
});
