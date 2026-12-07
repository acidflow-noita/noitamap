import Flatbush from 'flatbush';
import { expect, it } from 'vitest';
import { indexMarkerBounds } from '../src/telescope/marker-bounds';

it('preserves click targets and their item order when a three-world index is transferred', () => {
  const bounds = Float64Array.from([-40010, -20, -39990, 0, -2, 80, 8, 90, 39998, 5, 40008, 15, -1, 82, 4, 88]);
  const packed = indexMarkerBounds(bounds);
  const { data, originX, originY, bboxWidth, bboxHeight } = structuredClone(packed, { transfer: [packed.data] });
  expect([originX, originY, bboxWidth, bboxHeight]).toEqual([-40060, -70, 80118, 210]);
  const index = Flatbush.from(data);
  const hit = (x: number, y: number) => index.search(x - originX, y - originY, x - originX, y - originY).sort();
  expect(hit(-40000, -10)).toEqual([0]);
  expect(hit(0, 85)).toEqual([1, 3]);
  expect(hit(40000, 7)).toEqual([2]);
  expect(hit(1000, 7)).toEqual([]);
});
