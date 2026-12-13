import { afterEach, expect, it, vi } from 'vitest';
import { drawNavigationSprites, NavigationSprites } from '../src/telescope/navigation-sprites';

const gl = vi.hoisted(() => ({
  prepare: vi.fn(), draw: vi.fn(), release: vi.fn(), destroy: vi.fn(),
  surface: { style: { visibility: '' }, remove: vi.fn(), setAttribute: vi.fn() },
}));
vi.mock('../src/telescope/sprite-batch', () => ({
  SpriteRenderer: class {
    prepare = gl.prepare; draw = gl.draw; release = gl.release; destroy = gl.destroy; surface = gl.surface;
  },
}));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

function fixture() {
  gl.draw.mockReturnValue(true);
  let idle: (() => void) | undefined;
  vi.stubGlobal('requestIdleCallback', (f: () => void) => { idle = f; return 1; });
  vi.stubGlobal('cancelIdleCallback', () => { idle = undefined; });
  const canvas = { parentElement: {}, width: 1280, height: 720, after: vi.fn() };
  const ctx = { canvas, globalAlpha: 1, drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  const viewer = { viewport: {
    getZoom: () => 0.00001, getCenter: () => ({ x: 0, y: 0 }),
  }, isAnimating: () => true };
  const scenes = { id: 1 }, sprites = { id: 2 };
  const items = [
    { source: { __pixelScenes: true, navigationBatch: vi.fn(() => scenes) }, opacity: 1 },
    { source: { navigationBatch: vi.fn(() => sprites) }, _isMarkerLayer: true, opacity: 1 },
  ];
  const overlay = new NavigationSprites(viewer);
  const fallback = vi.fn();
  const draw = (edges = false) => overlay.draw(ctx, items, () => {
    for (const { source } of items)
      if (!drawNavigationSprites(ctx, source, edges && !!source.__pixelScenes)) fallback(source);
  });
  return { viewer, items, overlay, fallback, draw, ctx, canvas, scenes, sprites,
    idle() { const callback = idle; idle = undefined; callback?.(); } };
}

it('combines scenes and markers in order, includes them in snapshots and restores exact stationary sprites', () => {
  const f = fixture();
  f.draw();
  expect(gl.draw.mock.calls).toEqual([[f.ctx, f.scenes, 'first'], [f.ctx, f.sprites, 'over']]);
  expect(f.canvas.after).toHaveBeenCalledWith(gl.surface);
  f.overlay.snapshot(f.ctx);
  expect(f.ctx.drawImage).toHaveBeenCalledWith(gl.surface, 0, 0);
  expect(f.fallback).not.toHaveBeenCalled();
  f.viewer.isAnimating = () => false;
  f.draw();
  expect(f.fallback).toHaveBeenCalledTimes(2);
  expect(gl.surface.style.visibility).toBe('hidden');
  f.overlay.snapshot(f.ctx);
  expect(f.ctx.drawImage).toHaveBeenCalledOnce();
  f.overlay.destroy();
  expect(gl.surface.remove).toHaveBeenCalledOnce();
  expect(gl.release).toHaveBeenCalledTimes(2);
  f.idle();
  expect(gl.prepare).not.toHaveBeenCalled();
});

it('keeps native edges above scenes and below markers', () => {
  const f = fixture();
  f.draw(true);
  expect(gl.draw.mock.calls).toEqual([[f.ctx, f.scenes, 'copy'], [f.ctx, f.sprites, 'first']]);
  f.overlay.destroy();
});

it('replays a complete frame on Canvas if the second upload fails', () => {
  const f = fixture();
  gl.draw.mockReturnValueOnce(true).mockReturnValueOnce(false);
  f.draw();
  expect(f.canvas.after).not.toHaveBeenCalled();
  expect(f.fallback.mock.calls.slice(-2)).toEqual(f.items.map(i => [i.source]));
  expect(drawNavigationSprites(f.ctx, f.items[0].source)).toBe(false);
  f.overlay.destroy();
});

it('keeps one pair of atlases across a wheel reversal and releases at a settled close camera', () => {
  const f = fixture();
  f.draw(); f.idle();
  f.viewer.viewport.getZoom = () => 0.0002;
  f.draw();
  expect(f.fallback).toHaveBeenCalledTimes(2);
  expect(gl.surface.style.visibility).toBe('hidden');
  expect(gl.release).not.toHaveBeenCalled();
  f.viewer.viewport.getZoom = () => 0.00001;
  f.draw(); f.idle();
  expect(gl.surface.style.visibility).toBe('visible');
  expect(gl.release).not.toHaveBeenCalled();
  expect(gl.prepare).toHaveBeenCalledTimes(2);
  f.viewer.viewport.getZoom = () => 0.0002;
  f.viewer.isAnimating = () => false;
  f.draw();
  expect(gl.release.mock.calls).toEqual([[f.scenes], [f.sprites]]);
  f.overlay.destroy();
  expect(gl.release).toHaveBeenCalledTimes(2);
});

it('drops obsolete atlases and cancels pending preparation while zoomed in', () => {
  const f = fixture();
  f.draw();
  f.viewer.viewport.getZoom = () => 0.0002;
  f.draw(); f.idle();
  expect(gl.prepare).not.toHaveBeenCalled();
  f.items[1].source = { navigationBatch: vi.fn(() => ({ id: 3 })) };
  f.draw();
  expect(gl.release.mock.calls).toEqual([[f.scenes], [f.sprites]]);
  expect(f.items[1].source.navigationBatch).not.toHaveBeenCalled();
  f.overlay.destroy();
});

it('retires the old layer on replacement and uses Canvas on close zooms, clipped or translucent layers', () => {
  const f = fixture();
  f.draw(); f.idle();
  expect(gl.prepare).toHaveBeenCalledTimes(2);
  f.items[1].source.navigationBatch.mockReturnValue({ id: 3 });
  f.draw();
  expect(gl.release).toHaveBeenCalledWith(f.sprites);
  f.viewer.viewport.getZoom = () => 1;
  f.draw();
  expect(gl.surface.style.visibility).toBe('hidden');
  f.viewer.viewport.getZoom = () => 0.00001;
  f.items[0].opacity = 0.4;
  f.draw();
  f.items[0].opacity = 1;
  Object.assign(f.items[1], { getClip: () => ({}) });
  f.draw();
  expect(f.fallback).toHaveBeenCalledTimes(6);
  f.overlay.destroy();
});
