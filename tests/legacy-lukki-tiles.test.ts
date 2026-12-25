import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { createCanvas } from '@napi-rs/canvas';
import { expect, it } from 'vitest';
import { decodeCreatureTiles } from '../src/telescope/legacy-creature-tiles';

it('removes the baked ceiling overlap and seats the new Lukki foot on both sides of the Daily tile seam', () => {
  const bytes = gunzipSync(readFileSync('src/telescope/legacy-creatures/21fc13f0e58c.bin'));
  const repair = decodeCreatureTiles(Uint8Array.from(bytes).buffer, true);
  const ctx = createCanvas(516, 516).getContext('2d') as unknown as CanvasRenderingContext2D;
  const pixel = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data];

  // Seed 1783089203. The old sprite reaches (-2679, 7152) inside the
  // captured rock. A marker painted over another leg must survive.
  ctx.fillStyle = '#a1d27d';
  ctx.fillRect(395, 498, 1, 1);
  ctx.fillStyle = '#a2d27d';
  ctx.fillRect(397, 498, 1, 1);

  // World pixel (-2688, 7168) belongs to both tiles with DZI overlap.
  for (const [row, y] of [[75, 514], [76, 2]]) {
    ctx.fillStyle = '#150716';
    ctx.fillRect(386, y, 1, 1);
    repair.apply(17, 29, row, ctx);
    repair.apply(17, 29, row, ctx);
    expect(pixel(386, y)).toEqual([125, 192, 118, 255]);
  }
  expect(pixel(395, 498)).toEqual([0, 0, 0, 0]);
  expect(pixel(397, 498)).toEqual([162, 210, 125, 255]);
  for (let level = 11; level <= 17; level++) {
    const shift = 26 - level;
    expect(repair.affected(level, (17920 - 2679) >> shift, (31744 + 7152) >> shift)).toBe(true);
  }
});
