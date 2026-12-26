import { DOMMatrix } from '@napi-rs/canvas';
import { afterEach, expect, it, vi } from 'vitest';
import { planFor } from '../src/telescope/marker-plan';
import { createMarkerArt } from '../src/telescope/marker-art';
import { paintMarkerSprite, prepareMarkerSurface } from '../src/telescope/marker-paint';

it('copies the transferred sheet just once before repeated crops and closes only the worker handle', () => {
  const bitmap = { width: 1280, height: 1991, close: vi.fn() } as unknown as ImageBitmap;
  const drawImage = vi.fn(), context = { drawImage, imageSmoothingEnabled: true };
  const getContext = vi.fn(() => context);
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(public width: number, public height: number) {}
    getContext = getContext;
  });
  const surface = prepareMarkerSurface(bitmap);
  expect(surface).toMatchObject({ width: 1280, height: 1991 });
  expect(getContext).toHaveBeenCalledWith('2d', { willReadFrequently: true });
  expect(context.imageSmoothingEnabled).toBe(false);
  expect(drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0);
  expect(bitmap.close).toHaveBeenCalledOnce();
  const target = { drawImage: vi.fn() } as unknown as OffscreenCanvasRenderingContext2D;
  for (let i = 0; i < 5; i++) paintMarkerSprite(target, surface, 1, 2, 3, 4, i, 6, 3, 4, false);
  expect(target.drawImage).toHaveBeenCalledTimes(5);
  expect(drawImage).toHaveBeenCalledOnce();
});

it.each(['missing', 'lost', 'allocation', 'draw'])('retains the sheet when canvas preparation fails (%s)', failure => {
  const bitmap = { width: 123, height: 78, close: vi.fn() } as unknown as ImageBitmap;
  vi.stubGlobal('OffscreenCanvas', class {
    constructor() { if (failure === 'allocation') throw new RangeError(); }
    getContext() {
      if (failure === 'missing') return null;
      return {
        drawImage() { if (failure === 'draw') throw new Error(); },
        isContextLost: () => failure === 'lost',
      };
    }
  });
  expect(prepareMarkerSurface(bitmap)).toBe(bitmap);
  expect(bitmap.close).not.toHaveBeenCalled();
});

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


it('shares a full opening with navigation, then reuses only the sheet for the next seed', async () => {
  vi.stubGlobal('DOMMatrix', DOMMatrix);
  const copy = vi.fn(async () => ({ close() {} }));
  vi.stubGlobal('createImageBitmap', copy);
  const posted = vi.fn(), terminate = vi.fn();
  let reply!: (event: unknown) => void;
  vi.stubGlobal('Worker', class {
    postMessage = posted;
    terminate = terminate;
    set onmessage(fn: (event: unknown) => void) { reply = fn; }
  });
  const matrix = new DOMMatrix([0.01, 0, 0, 0.01, 123.25, 18.25]);
  const context = { canvas: { width: 1280, height: 722 }, getTransform: () => matrix,
    resetTransform: vi.fn(), transform: vi.fn(), globalAlpha: 1, save: vi.fn(), restore: vi.fn(),
    drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  const source = {} as HTMLImageElement;
  const make = () => createMarkerArt(104800, 70500, source, async () => new Float64Array(7), vi.fn(), true);
  const initial = { close: vi.fn() }, revised = { close: vi.fn() };
  const first = make();
  const pending = first.prime(context, matrix as unknown as globalThis.DOMMatrix);
  expect(first.matches(context)).toBe(false);
  await vi.waitFor(() => expect(posted).toHaveBeenCalledTimes(2));
  const plan = posted.mock.calls[1][0];
  expect(plan.world).toBeUndefined();
  expect(plan.view.height).toBeGreaterThan(context.canvas.height);
  expect(plan.view.matrix[4]).toBe(123.25);
  reply({ data: { image: initial } });
  await pending;
  expect(first.matches(context)).toBe(true);
  expect(first.preparing(context)).toBe(false);
  matrix.e = -40;
  expect(first.matches(context)).toBe(false);
  expect(first.draw(context, () => true)).toBe(true);
  expect(first.preparing(context)).toBe(true);
  expect(first.preparing(context)).toBe(true);
  expect(posted).toHaveBeenCalledTimes(3);
  expect(first.draw(context, () => false)).toBe(false);
  reply({ data: { image: revised } });
  expect(first.preparing(context)).toBe(false);
  expect(initial.close).not.toHaveBeenCalled();
  matrix.e = -41;
  expect(first.draw(context, () => true)).toBe(true);
  expect(context.drawImage).toHaveBeenLastCalledWith(initial, 0, 0);
  first.dispose();
  expect(first.preparing(context)).toBe(false);
  expect(initial.close).toHaveBeenCalledOnce();
  expect(revised.close).toHaveBeenCalledOnce();
  expect(terminate).not.toHaveBeenCalled();
  const second = make();
  const next = second.prime(context, matrix as unknown as globalThis.DOMMatrix);
  await vi.waitFor(() => expect(posted).toHaveBeenCalledTimes(5));
  expect(copy).toHaveBeenCalledOnce();
  expect(posted.mock.calls[3][0].sheet).toBeUndefined();
  expect(posted.mock.calls[4][0].world).toBeDefined();
  second.dispose();
  await next;
  expect(terminate).toHaveBeenCalledOnce();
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

it('shares the exact 4K projection when only the bottom margin lies beyond the display', () => {
  const matrix = new DOMMatrix([.028, 0, 0, .028, 476.25, 70.5]) as unknown as globalThis.DOMMatrix;
  const screen = { width: 3840, height: 2082 };
  const split = planFor(matrix, 104000, 72050, screen, false)!;
  const shared = planFor(matrix, 104000, 72050, screen, true)!;
  expect(split.view).toMatchObject({ width: 3390, height: 2082 });
  expect(split.world).toBeDefined();
  expect(shared.view).toBe(shared.world);
  expect(shared.view.matrix).toEqual(split.view.matrix);
  expect(shared.view.width).toBe(split.view.width);
  expect(shared.view.height).toBeGreaterThan(screen.height);
  const area = shared.view.width * shared.view.height;
  expect(area).toBeLessThanOrEqual(screen.width * screen.height);
  expect(area).toBeLessThan(split.view.width * split.view.height + split.world!.width * split.world!.height);
});

it('keeps separate marker rasters for clipped origins, small screens and oversized extensions', () => {
  const plan = (e: number, f: number, width: number, height: number) =>
    planFor(new DOMMatrix([.028, 0, 0, .028, e, f]) as unknown as globalThis.DOMMatrix,
      104000, 72050, { width, height }, true)!;
  for (const result of [plan(-12, 70, 3840, 2082), plan(480, -12, 3840, 2082),
    plan(480, 70, 1920, 1080), plan(999, 170, 3840, 2082), plan(999, 170, 5120, 2880)]) {
    expect(result.world).toBeDefined();
    expect(result.view).not.toBe(result.world);
  }
});

it('paints one 4K bitmap, retains it across panning, and closes it once', async () => {
  vi.stubGlobal('DOMMatrix', DOMMatrix);
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  const posted = vi.fn();
  let report!: (event: unknown) => void;
  vi.stubGlobal('Worker', class {
    postMessage = posted;
    terminate() {}
    set onmessage(fn: (event: unknown) => void) { report = fn; }
  });
  const matrix = new DOMMatrix([.028, 0, 0, .028, 476.25, 70.5]);
  const context = { canvas: { width: 3840, height: 2082 }, getTransform: () => matrix, resetTransform: vi.fn(),
    transform: vi.fn(), globalAlpha: 1, save: vi.fn(), restore: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  const art = createMarkerArt(104000, 72050, {} as HTMLImageElement, async () => new Float64Array(7), vi.fn(), true);
  const first = { close: vi.fn() }, next = { close: vi.fn() };
  try {
    const ready = art.prime(context, matrix as unknown as globalThis.DOMMatrix);
    await vi.waitFor(() => expect(posted).toHaveBeenCalledTimes(2));
    expect(posted.mock.calls[1][0].world).toBeUndefined();
    report({ data: { image: first } });
    await ready;
    expect(art.draw(context, () => false)).toBe(true);
    expect(context.drawImage).toHaveBeenLastCalledWith(first, 0, 0);
    matrix.e = -55;
    expect(art.draw(context, () => true)).toBe(true);
    expect(art.draw(context, () => false)).toBe(false);
    expect(posted).toHaveBeenCalledTimes(3);
    report({ data: { image: next } });
    expect(art.draw(context, () => false)).toBe(true);
    expect(context.drawImage).toHaveBeenLastCalledWith(next, 0, 0);
    expect(first.close).not.toHaveBeenCalled();
  } finally { art.dispose(); }
  expect(first.close).toHaveBeenCalledOnce();
  expect(next.close).toHaveBeenCalledOnce();
});
