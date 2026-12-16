import { afterEach, expect, it, vi } from 'vitest';
import { settledScenes } from '../src/telescope/settled-scenes';

function fixture() {
  vi.useFakeTimers();
  const matrix = { a: .012, b: 0, c: 0, d: .012, e: 5, f: 12 };
  const ctx = { canvas: { width: 1200, height: 740 }, globalAlpha: 1,
    getTransform: () => ({ ...matrix }), save: vi.fn(), resetTransform: vi.fn(),
    drawImage: vi.fn(), restore: vi.fn() } as unknown as CanvasRenderingContext2D;
  const targets: { width: number; height: number; lost?: () => void }[] = [];
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(public width: number, public height: number) { targets.push(this); }
    getContext() { return { setTransform: vi.fn() }; }
    lost?: () => void;
    addEventListener(_: string, lost: () => void) { this.lost = lost; }
  });
  const redraw = vi.fn();
  return { ctx, matrix, targets, redraw, layer: settledScenes(redraw) };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('publishes only the completed current camera and clears cancelled work', () => {
  const { layer, ctx, matrix, targets, redraw } = fixture();
  const next = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
  const paint = vi.fn(() => next);
  expect(layer.prepare(ctx, false, paint)).toBe(false);
  expect(layer.prepare(ctx, true, paint)).toBe(true);
  vi.advanceTimersToNextTimer();
  expect(layer.draw(ctx)).toBe(false);
  expect(layer.prepare(ctx, false, paint)).toBe(true);
  expect(paint).toHaveBeenCalledOnce();
  matrix.e += .00001;
  expect(layer.prepare(ctx, true, paint)).toBe(true);
  expect(targets[0].width).toBe(0);
  vi.runAllTimers();
  expect(next).toHaveBeenCalledTimes(2);
  expect(redraw).toHaveBeenCalledOnce();
  expect(layer.prepare(ctx, true, paint)).toBe(false);
  expect(layer.draw(ctx)).toBe(true);
  expect(ctx.drawImage).toHaveBeenCalledWith(targets[1], 0, 0);
  matrix.d += .001;
  expect(layer.draw(ctx)).toBe(false);
  layer.prepare(ctx, true, paint);
  layer.clear();
  vi.runAllTimers();
  expect(redraw).toHaveBeenCalledOnce();
  expect(targets.every(t => !t.width && !t.height)).toBe(true);
});

it('returns to the normal painter on context loss without retrying on every frame', () => {
  const { layer, ctx, targets, redraw } = fixture();
  const paint = vi.fn(() => () => true);
  expect(layer.prepare(ctx, true, paint)).toBe(true);
  targets[0].lost!();
  vi.runAllTimers();
  expect(redraw).toHaveBeenCalledOnce();
  expect(layer.prepare(ctx, true, paint)).toBe(false);
  expect(layer.draw(ctx)).toBe(false);
  expect(paint).toHaveBeenCalledOnce();
});
