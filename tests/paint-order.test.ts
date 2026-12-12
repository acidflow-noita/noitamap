import Flatbush from 'flatbush';
import { expect, it, vi } from 'vitest';
import { createPaintOrder } from '../src/telescope/paint-order';

function fixture(n: number) {
  const index = new Flatbush(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 37 % 101) - 20.5, y = (i * 13 % 57) - 8;
    index.add(x, y, x + i % 4, y + i % 7);
  }
  index.finish();
  return Flatbush.from(index.data);
}

it.each([31, 256, 10003, 40527])('preserves original paint order for %i overlapping rectangles across camera changes', count => {
  const index = fixture(count), ordered = createPaintOrder(index);
  const full = [index.minX, index.minY, index.maxX, index.maxY] as const;
  const saved = ordered(...full);
  const original = index.search(...full);
  for (const args of [
    full, [0, 0, 1, 1], [15, -200, 75, 200], [index.maxX, -99, index.maxX, 99],
    [40, 19, 95, 54], [-20.5, -8, -20.5, -8], [-100, -100, 42, 55], [91000, 77, 92000, 78],
  ] as const) {
    const [left, top, right, bottom] = args;
    expect(ordered(left, top, right, bottom)).toEqual(index.search(left, top, right, bottom).sort((a, b) => a - b));
  }
  expect(ordered(...full)).toBe(saved);
  expect(saved).toEqual(original.slice().sort((a, b) => a - b));
  expect(index.search(...full)).toEqual(original);
});

it('does not query or reallocate for full coverage and still queries the tree for a clipped view', () => {
  const index = fixture(500), ordered = createPaintOrder(index);
  const search = vi.spyOn(index, 'search');
  expect(ordered(-100, -100, 200, 200)).toBe(ordered(-101, -101, 201, 201));
  expect(search).not.toHaveBeenCalled();
  ordered(-1, -1, 1, 1);
  expect(search).toHaveBeenCalledExactlyOnceWith(-1, -1, 1, 1);
});
