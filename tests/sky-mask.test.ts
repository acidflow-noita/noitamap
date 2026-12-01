import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { capturedSkyMask, restoreCaptureEdges, SkyGuide } from '../src/sky/mask';

function maskFor(rows: string[], classify: (x: number, y: number) => number) {
  const w = rows[0].length, h = rows.length, pixels = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const p = 4 * (j * w + i);
    pixels[p] = rows[j][i] === '#' ? 1 : 0;
    pixels[p + 3] = rows[j][i] === ' ' ? 0 : 255;
  }
  const { bits } = capturedSkyMask({ classify }, 0, 0, 1, w, h, pixels);
  return rows.map((row, j) => [...row].map((_, i) => {
    const n = j * w + i;
    return (bits[n >>> 3] >>> (n & 7)) & 1 ? 'S' : '.';
  }).join(''));
}

it('preserves even one-channel foreground and the black interior of a floating landmark', () => {
  const input = ['.......', '.#####.', '.#...#.', '.#####.', '... ...'];
  expect(maskFor(input, () => 2)).toEqual(['SSSSSSS', 'S.....S', 'S.....S', 'S.....S', 'SSS.SSS']);
});

it('distinguishes black exterior fringes from a second open but unconfirmed black region', () => {
  const input = ['...#...', '...#...', '...#...'];
  expect(maskFor(input, (x, y) => x === 1 && y === 1 ? 2 : 1)).toEqual(['SSS....', 'SSS....', 'SSS....']);
  expect(maskFor(input, () => 0)).toEqual(['.......', '.......', '.......']);
});

it('admits air behind Minä and the suppressed desert ruin while protecting erased Mines terrain', () => {
  const path = new URL('../src/sky/sky-mask-regular.bin', import.meta.url);
  const guide = new SkyGuide(Uint8Array.from(gunzipSync(readFileSync(path))).buffer);
  for (const [x, y] of [[216, -92], [234, -85], [230, -104], [228, -106], [50860, -90]])
    expect(guide.classify(x, y, 1)).toBeGreaterThan(0);
  expect(guide.classify(1050, 150, 1)).toBe(0);
});

it('restores only the sky fraction of filtered capture edges, keeping the original weighted snow color', () => {
  const sky = new Uint8ClampedArray([148, 152, 153, 128, 0, 0, 0, 0]);
  const result = restoreCaptureEdges(sky, { alpha: Uint8Array.of(128, 0), foreground: new Map([[0, 0x355165]]) });
  expect([...result]).toEqual([127, 157, 178, 255, 0, 0, 0, 0]);
});

it.each(['regular', 'nightmare', 'ng-plus'])('reads the in-game capture guide for %s at world coordinates', mode => {
  const path = new URL('../src/sky/sky-mask-' + mode + '.bin', import.meta.url);
  const packed = gunzipSync(readFileSync(path));
  const guide = new SkyGuide(Uint8Array.from(packed).buffer);
  expect(guide.classify(0, -2000, 1)).toBe(2);
  expect(guide.intersects(-512, -2560, 1024, 1024)).toBe(true);
  // The capture mod erased underground cells, including these Mines cells, to
  // the same opaque RGB black. The fully populated reference closes the floor.
  expect(guide.classify(1050, 150, 1)).toBe(0);
  expect(guide.classify(1050, 1500, 1)).toBe(0);
  expect(guide.intersects(0, 1024, 512, 1024)).toBe(false);
  expect(guide.intersects(53760 + 512, -2048, 512, 512)).toBe(false);
  expect(guide.classify(0, -64, 2048)).toBe(0);
});
