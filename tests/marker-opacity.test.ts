import { createCanvas } from '@napi-rs/canvas';
import { afterEach, expect, it, vi } from 'vitest';
import { markerOpacity, transparentMarker } from '../src/telescope/marker-opacity';

afterEach(() => vi.unstubAllGlobals());

function makeSheet() {
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(w: number, h: number) { return createCanvas(w, h); }
  });
  // Deliberately use a stride that crosses bit-word boundaries. Opaque
  // neighbours touch each crop, some edges and corners are visible.
  const sheet = createCanvas(83, 67);
  const ctx = sheet.getContext('2d');
  ctx.fillStyle = '#5ce';
  ctx.fillRect(0, 0, sheet.width, sheet.height);
  for (let i = 0; i < 20; i++) {
    const x = i % 5 * 16 + 1, y = Math.floor(i / 5) * 16 + 1;
    ctx.clearRect(x, y, 14, 14);
    ctx.fillStyle = i % 2 ? 'rgba(30, 150, 190, .25)' : '#f38';
    ctx.fillRect(x + 2, y + 2, 10, 10);
    if (i % 3 === 0) ctx.fillRect(x + i % 14, y, 1, 14);
    if (i % 4 === 0) ctx.fillRect(x, y + 13, 14, 1);
    if (i % 5 === 0) ctx.fillRect(x + 13, y, 1, 1);
  }
  return sheet;
}

it('preserves exact antialiased overview pixels across crop edges, ties and fractional camera positions', () => {
  const sheet = makeSheet();
  const mask = markerOpacity(sheet as unknown as OffscreenCanvas);
  expect(mask?.bits.length).toBe(Math.ceil(sheet.width * sheet.height / 32));
  for (const scale of [1 / 512, .009792751632630825, 1 / 64, .033, 1 / 16]) {
    const tx = scale * 12 - 1, ty = -scale * 21;
    const clear = transparentMarker(mask, [scale, 0, 0, scale, tx, ty])!;
    const contexts = [0, 1].map(() => {
      const c = createCanvas(131, 68).getContext('2d');
      c.imageSmoothingEnabled = false;
      c.setTransform(scale, 0, 0, scale, tx, ty);
      return c;
    });
    let skipped = 0;
    for (let i = 0; i < 8192; i++) {
      const sx = i % 5 * 16 + 1, sy = Math.floor(i / 5) % 4 * 16 + 1;
      const x = (i % 128 + (i * 37 % 64) / 64 - tx) / scale;
      const y = (Math.floor(i / 128) + (i * 53 % 63) / 64 - ty) / scale;
      contexts[0].drawImage(sheet, sx, sy, 14, 14, x, y, 14, 14);
      if (clear(sx, sy, 14, 14, x, y)) skipped++;
      else contexts[1].drawImage(sheet, sx, sy, 14, 14, x, y, 14, 14);
    }
    expect(skipped).toBeGreaterThan(0);
    const [reference, output] = contexts.map(c => Buffer.from(c.getImageData(0, 0, 131, 68).data));
    expect(output.equals(reference), 'different image at scale ' + scale).toBe(true);
  }
});

it('leaves the entire sheet alone when the renderer bleeds into adjacent atlas cells', () => {
  const read = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() {
      return {
        fillRect() {}, clearRect() {}, scale() {}, drawImage() {},
        getImageData: () => ({ data: new Uint8Array(20).fill(255) }),
      };
    }
  });
  const sheet = { width: 25, height: 20, getContext: () => ({ getImageData: read }) };
  expect(markerOpacity(sheet as unknown as OffscreenCanvas)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

it('falls back on rotations, reflections, large scales, fractional crops and inaccessible sheets', () => {
  const sheet = makeSheet();
  const mask = markerOpacity(sheet as unknown as OffscreenCanvas);
  const a = 1 / 64;
  for (const m of [[0, a, -a, 0, 0, 0], [a, 0, .001, a, 0, 0], [-a, 0, 0, a, 0, 0],
    [1, 0, 0, 1, 0, 0], [a, 0, 0, a, 1e6, 0]]) expect(transparentMarker(mask, m)).toBeUndefined();
  const clear = transparentMarker(mask, [a, 0, 0, a, 0, 0])!;
  expect(clear(17.1, 1, 14, 14, 0, 0)).toBe(false);
  expect(clear(17, 1, 14, 14, 25, 25)).toBe(false); // interior
  expect(clear(17, 1, 14, 14, Infinity, 0)).toBe(false);
  expect(clear(17, 1, 14, 14, 0, 0)).toBe(true);
  expect(clear(1, 1, 14, 14, 0, 0)).toBe(false); // opaque lower right corner
  expect(markerOpacity({ width: 20, height: 20, getContext() { throw Error(); } } as unknown as OffscreenCanvas)).toBeUndefined();
  expect(markerOpacity({ width: 20, height: 20 } as ImageBitmap)).toBeUndefined();
});
