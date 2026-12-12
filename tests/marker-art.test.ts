import { DOMMatrix } from '@napi-rs/canvas';
import { afterEach, expect, it, vi } from 'vitest';
import { createMarkerArt } from '../src/telescope/marker-art';

afterEach(() => vi.unstubAllGlobals());

it('uses original device coordinates for settled sprites and complete world coverage during a pan', async () => {
  vi.stubGlobal('DOMMatrix', DOMMatrix);
  vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: vi.fn() })));
  const posted = vi.fn(), terminate = vi.fn();
  let report: (event: unknown) => void;
  vi.stubGlobal('Worker', class {
    postMessage = posted;
    terminate = terminate;
    set onmessage(fn: (event: unknown) => void) { report = fn; }
  });
  const screen = { width: 200, height: 100 };
  const camera = [0.2, 0, 0, 0.2, -7.25003064, 14.50000872];
  const matrix = new DOMMatrix(camera.map(Math.fround));
  const context = { canvas: screen, getTransform: () => matrix, resetTransform: vi.fn(), transform: vi.fn(),
    globalAlpha: 1, save: vi.fn(), restore: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  const art = createMarkerArt(2048, 128, {} as HTMLImageElement, async () => new Float64Array(7), vi.fn());
  const image = { close: vi.fn() }, world = { close: vi.fn() }, next = { close: vi.fn() };
  try {
    const ready = art.prime(context, new DOMMatrix(camera) as unknown as globalThis.DOMMatrix);
    await vi.waitFor(() => expect(posted).toHaveBeenCalledTimes(2));
    const { view, world: navigation } = posted.mock.calls[1][0];
    expect(view.matrix).toEqual(camera.map(Math.fround));
    expect(view.matrix).not.toEqual(camera);
    expect(navigation.width).toBeGreaterThan(screen.width);
    report!({ data: { image, world } }); await ready;
    expect(art.draw(context, () => false)).toBe(true);
    expect(context.drawImage).toHaveBeenLastCalledWith(image, 0, 0);
    for (let i = 0; i < 16; i++) {
      matrix.e += 1;
      expect(art.draw(context, () => true)).toBe(true);
      expect(context.drawImage).toHaveBeenLastCalledWith(world, 0, 0);
    }
    expect(posted).toHaveBeenCalledTimes(2);
    expect(art.draw(context, () => false)).toBe(false);
    expect(posted).toHaveBeenCalledTimes(3);
    expect(posted.mock.calls[2][0].view.matrix[4]).toBe(matrix.e);
    report!({ data: { image: next } });
    expect(art.draw(context, () => false)).toBe(true);
    expect(context.drawImage).toHaveBeenLastCalledWith(next, 0, 0);
  } finally { art.dispose(); }
  for (const bitmap of [image, world, next]) expect(bitmap.close).toHaveBeenCalledOnce();
  expect(terminate).toHaveBeenCalledOnce();
});

it('keeps regional sprites at the live camera throughout a zoom and caches only the settled artwork', async () => {
  vi.stubGlobal('DOMMatrix', DOMMatrix);
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  const posted = vi.fn();
  let report: (event: unknown) => void;
  vi.stubGlobal('Worker', class {
    postMessage = posted;
    terminate() {}
    set onmessage(fn: (event: unknown) => void) { report = fn; }
  });
  const matrix = new DOMMatrix([0.25, 0, 0, 0.25, -8192, -2048]);
  const context = { canvas: { width: 1200, height: 800 }, getTransform: () => matrix, resetTransform: vi.fn(),
    transform: vi.fn(), globalAlpha: 1, save: vi.fn(), restore: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  const art = createMarkerArt(100000, 70000, {} as HTMLImageElement, async () => new Float64Array(7), vi.fn());
  try {
    expect(art.prime(context, matrix as unknown as globalThis.DOMMatrix)).toBeUndefined();
    await vi.waitFor(() => expect(posted).toHaveBeenCalledTimes(2));
    expect(posted.mock.calls[1][0].world).toBeUndefined();
    const image = { close: vi.fn() };
    report!({ data: { image } });
    expect(art.draw(context, () => false)).toBe(true);
    matrix.a = matrix.d = 0.3;
    expect(art.draw(context, () => true)).toBe(false);
    matrix.e -= 50;
    expect(art.draw(context, () => true)).toBe(false);
    expect(posted).toHaveBeenCalledTimes(2);
    expect(art.draw(context, () => false)).toBe(false);
    const next = { close: vi.fn() };
    report!({ data: { image: next } });
    expect(art.draw(context, () => false)).toBe(true);
    expect(context.drawImage).toHaveBeenLastCalledWith(next, 0, 0);
    expect(image.close).toHaveBeenCalledOnce();
  } finally { art.dispose(); }
});


it('discards a queued settled view if a new overview gesture starts before the previous reply', async () => {
  vi.stubGlobal('DOMMatrix', DOMMatrix);
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  const posted = vi.fn();
  let report: (event: unknown) => void;
  vi.stubGlobal('Worker', class {
    postMessage = posted;
    terminate() {}
    set onmessage(fn: (event: unknown) => void) { report = fn; }
  });
  const matrix = new DOMMatrix([0.02, 0, 0, 0.02, 0, 0]);
  const context = { canvas: { width: 1200, height: 800 }, getTransform: () => matrix, resetTransform: vi.fn(),
    transform: vi.fn(), globalAlpha: 1, save: vi.fn(), restore: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  const art = createMarkerArt(100000, 70000, {} as HTMLImageElement, async () => new Float64Array(7), vi.fn());
  const image = { close: vi.fn() }, world = { close: vi.fn() }, obsolete = { close: vi.fn() };
  try {
    // A first wide view still starts the worker even during navigation.
    expect(art.draw(context, () => true)).toBe(false);
    await vi.waitFor(() => expect(posted).toHaveBeenCalledTimes(2));
    report!({ data: { image, world } });
    matrix.e = -10;
    expect(art.draw(context, () => false)).toBe(false);
    matrix.e = -20;
    expect(art.draw(context, () => false)).toBe(false);
    matrix.e = -30;
    expect(art.draw(context, () => true)).toBe(true);
    report!({ data: { image: obsolete } });
    expect(obsolete.close).toHaveBeenCalledOnce();
    expect(posted).toHaveBeenCalledTimes(3);
    expect(art.draw(context, () => false)).toBe(false);
    expect(posted).toHaveBeenCalledTimes(4);
    expect(posted.mock.calls[3][0].view.matrix[4]).toBe(-30);
  } finally { art.dispose(); }
});
