import { afterEach, expect, it, vi } from 'vitest';
import { beginSceneTransfer, settledScenes } from '../src/telescope/settled-scenes';

function fixture(revision = () => 0) {
  vi.useFakeTimers();
  const matrix = { a: .012, b: 0, c: 0, d: .012, e: 5, f: 12 };
  const ctx = { canvas: { width: 1200, height: 740 }, globalAlpha: 1,
    getTransform: () => ({ ...matrix }), save: vi.fn(), resetTransform: vi.fn(),
    drawImage: vi.fn(), clearRect: vi.fn(), restore: vi.fn() } as unknown as CanvasRenderingContext2D;
  const targets: { width: number; height: number; lostContext: boolean; clearRect: ReturnType<typeof vi.fn>; drawImage: ReturnType<typeof vi.fn>; lost?: () => void }[] = [];
  vi.stubGlobal('OffscreenCanvas', class {
    lostContext = false;
    clearRect = vi.fn();
    drawImage = vi.fn();
    constructor(public width: number, public height: number) { targets.push(this); }
    getContext() { return { setTransform: vi.fn(), clearRect: this.clearRect, drawImage: this.drawImage, isContextLost: () => this.lostContext }; }
    lost?: () => void;
    addEventListener(_: string, lost: () => void) { this.lost = lost; }
  });
  const redraw = vi.fn();
  return { ctx, matrix, targets, redraw, layer: settledScenes(redraw, revision) };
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

it('holds just one initial raster, restoring its existing clip only on the matching camera', () => {
  const { ctx, layer, matrix, redraw, targets } = fixture();
  expect(layer.canCapture(ctx)).toBe(false);
  layer.capture(ctx);
  expect(targets).toHaveLength(0);
  layer.onClearSurface(ctx, () => {
    expect(layer.canCapture(ctx)).toBe(true);
    expect(layer.canCapture({ ...ctx } as CanvasRenderingContext2D)).toBe(false);
    layer.capture(ctx);
    layer.capture(ctx);
    expect(layer.draw(ctx)).toBe(false);
    expect(layer.draw(ctx, true)).toBe(true);
    matrix.e += .00001;
    expect(layer.draw(ctx, true)).toBe(false);
    matrix.e = 5;
    ctx.globalAlpha = .25;
    expect(layer.draw(ctx, true)).toBe(false);
    ctx.globalAlpha = 1;
    ctx.canvas.width++;
    expect(layer.draw(ctx, true)).toBe(false);
    ctx.canvas.width--;
    targets[0].lost!();
    expect(layer.draw(ctx, true)).toBe(false);
    layer.capture(ctx);
  });
  expect(redraw).toHaveBeenCalledOnce();
  expect(targets).toHaveLength(1);
  expect(targets[0].width).toBe(0);
  expect(layer.canCapture(ctx)).toBe(false);
});

it('never leaves a capture active after a failed paint and skips oversized surfaces', () => {
  const { ctx, layer, targets } = fixture();
  expect(() => layer.onClearSurface(ctx, () => { throw Error('interrupted paint'); })).toThrow();
  expect(layer.canCapture(ctx)).toBe(false);
  ctx.canvas.width = ctx.canvas.height = 4096;
  layer.onClearSurface(ctx, () => layer.capture(ctx));
  expect(targets).toHaveLength(0);
});

it('discards an incomplete border repair and leaves the cleared pass ready for a full redraw', () => {
  let revision = 0;
  const { ctx, layer, targets, redraw } = fixture(() => revision);
  layer.onClearSurface(ctx, () => layer.capture(ctx));
  expect(layer.draw(ctx, true)).toBe(false);
  revision++;
  layer.onClearSurface(ctx, () => {
    expect(layer.draw(ctx, true)).toBe('refresh');
    expect(ctx.drawImage).not.toHaveBeenCalled();
    targets[0].drawImage.mockImplementationOnce(() => { throw Error('interrupted copy'); });
    expect(layer.refresh(ctx, [[8, 5, 12, 10]])).toBe(false);
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 1200, 740);
    expect(layer.canCapture(ctx)).toBe(false);
  });
  expect(redraw).toHaveBeenCalledOnce();
  expect(targets[0].width).toBe(0);
});

it.each(['abort', 'other drawer', 'resize', 'lost', 'failed clear', 'ordinary clear', 'not switching', 'asynchronous'])(
  'uses a fresh scene target after %s', reason => {
    const { layer, ctx, targets } = fixture();
    const drawer = {};
    if (reason === 'asynchronous') {
      layer.prepare(ctx, true, () => () => true);
      vi.runAllTimers();
    } else layer.onClearSurface(ctx, () => layer.capture(ctx), drawer);
    const release = reason === 'not switching' ? undefined : beginSceneTransfer(drawer);
    if (reason === 'failed clear') targets[0].clearRect.mockImplementationOnce(() => { throw Error('lost'); });
    layer.clear(reason !== 'ordinary clear');
    if (reason === 'lost') targets[0].lostContext = true;
    if (reason === 'abort') release?.();
    if (reason === 'resize') ++ctx.canvas.width;
    const next = settledScenes(vi.fn());
    next.onClearSurface(ctx, () => next.capture(ctx), reason === 'other drawer' ? {} : drawer);
    release?.();
    expect(targets).toHaveLength(2);
    expect(targets[0].width).toBe(0);
    expect(targets[1].width).toBe(ctx.canvas.width);
    next.clear();
  },
);
