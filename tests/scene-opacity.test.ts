import { createCanvas } from '@napi-rs/canvas';
import { afterEach, expect, it, vi } from 'vitest';
import { transparentScene } from '../src/telescope/scene-opacity';

afterEach(() => vi.unstubAllGlobals());

function canvasSurface() {
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(w: number, h: number) {
      const canvas = createCanvas(w, h);
      return Object.assign(canvas, { transferToImageBitmap() {
        return Object.assign(canvas, { close() {} });
      } });
    }
  });
}

function transform(a: number, e = 0, f = 0) {
  return { a, b: 0, c: 0, d: a, e, f } as DOMMatrix;
}

it('keeps fractional edge coverage for native sprites over existing scene pixels', () => {
  canvasSurface();
  const colors = ['rgba(15,140,250,.03)', '#e4b207', 'rgba(50,255,218,.8)'];
  const images = [10, 20, 30, 60, 64].map((w, i) => {
    const h = i % 2 ? 40 : 10;
    const src = createCanvas(w, h);
    const p = src.getContext('2d');
    p.fillStyle = colors[i % colors.length];
    p.fillRect(2, 2, w - 4, h - 4);
    if (i === 1) p.fillRect(w - 1, h - 1, 1, 1);
    if (i === 2) p.fillRect(0, 0, w, 1);
    if (i === 3) p.fillRect(0, 0, 1, h);
    return src;
  });
  for (const scale of [1 / 512, .009792751632630825, 1 / 64, .033, 1 / 16]) {
    const tx = scale * 12 - 1, ty = -scale * 21;
    const skip = transparentScene(transform(scale, tx, ty));
    expect(skip).toBeTypeOf('function');
    const contexts = [0, 1].map(() => {
      const c = createCanvas(128, 66).getContext('2d');
      c.imageSmoothingEnabled = false;
      c.fillStyle = 'rgba(110,55,247,.4)';
      c.fillRect(0, 0, 128, 66);
      c.setTransform(scale, 0, 0, scale, tx, ty);
      return c;
    });
    let skipped = 0;
    for (let i = 0; i < 4096; i++) {
      const src = images[i % images.length];
      const x = (i % 64 + (i * 37 % 64) / 64 - tx) / scale;
      const y = (Math.floor(i / 64) + (i * 53 % 63) / 64 - ty) / scale;
      contexts[0].drawImage(src, x, y);
      if (skip!(src as unknown as ImageBitmap, x, y)) skipped++;
      else contexts[1].drawImage(src, x, y);
    }
    expect(skipped).toBeGreaterThan(0);
    const [direct, guarded] = contexts.map(c => Buffer.from(c.getImageData(0, 0, 128, 66).data));
    expect(guarded.equals(direct), 'pixel difference at scale ' + scale).toBe(true);
  }
});

it('leaves unbounded, large, inaccessible and ambiguous inputs to the native rasterizer', () => {
  canvasSurface();
  const a = 1 / 64;
  const skip = transparentScene(transform(a))!;
  const empty = createCanvas(10, 10) as unknown as ImageBitmap;
  expect(skip(empty, 0, 0)).toBe(true);
  expect(skip(empty, 26, 26)).toBe(false);
  expect(skip(empty, Number.NaN, 0)).toBe(false);
  expect(skip(empty, 4e7, 0)).toBe(false);
  expect(skip({ width: 20, height: 10 } as ImageBitmap, 0, 0)).toBe(false);
  expect(skip(createCanvas(80, 40) as unknown as ImageBitmap, 0, 0)).toBe(false);
  for (const change of [{ a: 1 }, { d: -a }, { b: a }, { c: 1e-7 }, { a: 1 / 4096 }]) {
    expect(transparentScene({ ...transform(a), ...change } as DOMMatrix)).toBeUndefined();
  }
  vi.stubGlobal('OffscreenCanvas', undefined);
  expect(transparentScene(transform(a))).toBeUndefined();
});

it('keeps all draws if the native image sampler prefilters edges', () => {
  vi.stubGlobal('OffscreenCanvas', class {
    transferToImageBitmap() { return { close() {} }; }
    getContext() {
      return {
        canvas: this, fillRect() {}, scale() {}, drawImage() {},
        getImageData: () => ({ data: new Uint8Array(20).fill(255) })
      };
    }
  });
  expect(transparentScene(transform(1 / 64))).toBeUndefined();
});
