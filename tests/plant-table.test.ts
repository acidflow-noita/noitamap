import { expect, it } from 'vitest';
import { insertPlantRows, PLANT_ROW_SHIFT } from '../src/telescope/plant-table';

function fixture() {
  const data = new Float32Array(512 * 4 * 3);
  data.set([87, 3, 51, 201], (512 + 4) * 4);
  data.fill(13, 512 * 4 * 2);
  return { width: 512, height: 3, data, liquidRow: 1, bytes: 512 * 16 };
}

it.each([1, 2])('keeps absolute plant coordinates independent in %i worlds on each side', radius => {
  const table = fixture();
  const worlds = Array.from({length: radius * 2 + 1}, (_, i) => {
    const pw = i - radius;
    return { pw, points: [{ x: 20 + pw * 32768, y: -11 + pw }] };
  });
  const initial = table.data;
  insertPlantRows(table, [{cell: 4, worlds}], 169, 2048);
  expect(table.height).toBe(4);
  const start = (512 + 4) * 4;
  const header = table.data.subarray(start, start + 4);
  expect([header[0],header[1],header[2] & 255,header[3]]).toEqual([87, 3, 51, 201]);
  expect(table.data.subarray(-2048)).toEqual(initial.subarray(-2048));
  for (const {pw, points} of worlds) {
    const row = header[2] >> PLANT_ROW_SHIFT;
    const texel = (row * table.width + 20) * 4;
    const packed = table.data[texel + Math.abs(pw)];
    expect((packed >> (pw > 0 ? 10 : 0)) & 1023).toBe((points[0].y & 511) + 1);
    expect(table.data[texel + 3]).toBe(169);
    expect(table.data[texel + 5]).toBe(0);
  }
});

it('leaves empty and over-budget terrain tables intact', () => {
  const table = fixture(), first = table.data;
  insertPlantRows(table,[],169,2048);
  expect(table.data).toBe(first);
  expect(() => insertPlantRows(table, [{cell: 0, worlds: [{ pw: 0, points: [] }]}],169,3)).toThrow();
  expect(table.data).toBe(first);
});
