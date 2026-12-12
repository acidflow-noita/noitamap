import { expect, it, vi } from 'vitest';
import { engineWorld } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { expectedMaterials, loadFixture } from '../lib/noita-telescope-vm/test/helpers/fixtures.mjs';
import { pyramidCeilingAnchors, pyramidCeilingColumns } from '../src/telescope/vegetation-anchors';
import capture from './fixtures/terrain/pyramid-ceilings.json';

// Take the inputs from the unmodified headless terrain generator. Both
// expected outputs below come from game captures, independently of it.
async function terrain() {
  const world = await engineWorld({ seed: capture.seed });
  const solidAt = (x: number, y: number) => world.field.materialAt(x, y) > 0;
  const isPyramidAt = (x: number, y: number) => world.resolvedCellAt(x, y).color === 0x967f11;
  return { world, solidAt, isPyramidAt };
}

it.each(['temple_pyramid_materials', 'pyramid_chamber'])('matches every Noita material in %s', async name => {
  const { world, solidAt, isPyramidAt } = await terrain();
  const fixture = loadFixture(name);
  const expected = expectedMaterials(fixture);
  expect(fixture.seed).toBe(capture.seed);
  const { x, y, w, h } = fixture.world;
  const anchors = pyramidCeilingAnchors(fixture.seed, Math.floor(x / 512) * 512,
    Math.floor(y / 512) * 512, solidAt, isPyramidAt);
  const actual = [];
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) {
      const anchor = anchors.some(hit => hit.x === col && hit.y === row);
      actual.push(anchor ? 'ceiling_plant_material' : world.materialName(world.field.materialAt(col, row)));
    }
  }
  expect(actual).toEqual(expected);
});

it('recovers every grass texel still attached to an original ceiling across the eight Regular chunks', async () => {
  const { solidAt, isPyramidAt } = await terrain();
  let attached = 0, detached = 0;
  for (const { x0, y0, grassPixels } of capture.tiles) {
    const anchors = pyramidCeilingAnchors(capture.seed, x0, y0, solidAt, isPyramidAt);
    const columns = pyramidCeilingColumns(capture.seed, x0);
    expect(columns).toEqual([...new Set(columns)].sort((a, b) => a - b));
    expect(anchors.every(hit => columns.includes(hit.x) && !solidAt(hit.x, hit.y) &&
      solidAt(hit.x, hit.y - 1) && isPyramidAt(hit.x, hit.y))).toBe(true);
    // This RGB capture includes grown sprites and movement. It confirms
    // locations of visible roots, not absence wherever a sprite covers one.
    for (const [x, y] of grassPixels) {
      if (!solidAt(x, y - 1) || solidAt(x, y)) { detached++; continue; }
      expect(anchors).toContainEqual({ x, y });
      attached++;
    }
  }
  expect({ attached, detached }).toEqual({ attached: 145, detached: 4 });
});

it('keeps chunk scans isolated and checks the biome after advancing the shared row RNG', () => {
  const { seed, tiles: [{ x0, y0 }] } = capture;
  const material = vi.fn(() => false);
  expect(pyramidCeilingAnchors(seed, x0, y0, material, () => false)).toEqual([]);
  expect(material).not.toHaveBeenCalled();
  const strata = (x: number, y: number) => {
    if (x < x0 || x >= x0 + 512 || y < y0 || y >= y0 + 510) throw Error('Read outside the scan');
    return (y - y0) % 2 === 0;
  };
  const all = pyramidCeilingAnchors(seed, x0, y0, strata, () => true);
  const right = pyramidCeilingAnchors(seed, x0, y0, strata, x => x >= x0 + 256);
  expect(all.length).toBeGreaterThan(right.length);
  expect(right.length).toBeGreaterThan(0);
  expect(right).toEqual(all.filter(hit => hit.x >= x0 + 256));
  expect(pyramidCeilingAnchors(seed, x0, y0, strata, () => true)).toEqual(all);
});
