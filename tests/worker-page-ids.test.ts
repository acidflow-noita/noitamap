import { expect, it } from 'vitest';
import { packGenerationPage, preparePageIDs } from '../src/telescope/generation-page';

it('preserves ASCII links at decimal boundaries, signed zero and rounding ties', () => {
  const values = [-0, 0, 0.5, -0.5, 0.625, -0.625, 1, 2, 3, 4, -1, -2, -3, -4, 9999999, -9999999];
  for (let n = 10; n <= 1000000; n *= 10)
    for (const d of [-1, -0.5, 0, 0.5]) values.push(n + d, -(n + d));
  for (const offset of [0, 100, 9999, 10000000 - values.length]) {
    const rows = values.map((x, i) => ({
      type: 'enemies', items: [{ type: 'entity', entity: 'bat', x: -x, y: x }],
      x, y: values[(i + 1) % values.length], biome: 'crypt',
    }));
    const expected = rows.map(({ x, y }, i) => {
      const parent = `d-pw_-1_0_enemies_${Math.round(x)}_${Math.round(y)}_${i + offset}`;
      return `${parent}\nd-${parent}_item_entity_${Math.round(-x)}_${Math.round(x)}_0\n`;
    }).join('');
    const page = packGenerationPage(rows, '-1,0', offset, true);
    expect(new TextDecoder().decode(preparePageIDs(page))).toBe(expected);
  }
});
