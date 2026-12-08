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
    matrix.e += 16;
    expect(art.draw(context, () => true)).toBe(true);
    expect(context.drawImage).toHaveBeenLastCalledWith(world, 0, 0);
    expect(art.draw(context, () => false)).toBe(false);
    report!({ data: { image: next } });
    expect(art.draw(context, () => false)).toBe(true);
    expect(context.drawImage).toHaveBeenLastCalledWith(next, 0, 0);
  } finally { art.dispose(); }
  for (const bitmap of [image, world, next]) expect(bitmap.close).toHaveBeenCalledOnce();
  expect(terminate).toHaveBeenCalledOnce();
});
