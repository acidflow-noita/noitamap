import { afterEach, expect, it, vi } from 'vitest';
import { drawNavigationSprites, navigationBorderPainter, navigationEdgePainter, NavigationSprites } from '../src/telescope/navigation-sprites';

const gl = vi.hoisted(() => ({
  prepare: vi.fn(), draw: vi.fn(), paintPatch: vi.fn(), release: vi.fn(), destroy: vi.fn(),
  surface: { style: { visibility: '' }, remove: vi.fn(), setAttribute: vi.fn() },
}));
vi.mock('../src/telescope/sprite-batch', () => ({
  SpriteRenderer: class {
    static readonly patchSide = 258;
    paintPatch = gl.paintPatch;
    prepare = gl.prepare; draw = gl.draw; release = gl.release; destroy = gl.destroy; surface = gl.surface;
  },
}));
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

function fixture() {
  gl.draw.mockReturnValue(true);
  gl.prepare.mockReturnValue(true);
  let idle: IdleRequestCallback | undefined;
  vi.stubGlobal('requestIdleCallback', (f: IdleRequestCallback) => { idle = f; return 1; });
  vi.stubGlobal('cancelIdleCallback', () => { idle = undefined; });
  const canvas = { parentElement: {}, style: { visibility: 'visible' }, width: 1280, height: 720, after: vi.fn() };
  const ctx = { canvas, globalAlpha: 1, drawImage: vi.fn() } as unknown as CanvasRenderingContext2D;
  const handlers = new Map<string, () => void>();
  const viewer = {
    addHandler: (event: string, fn: () => void) => handlers.set(event, fn),
    removeHandler: (event: string, fn: () => void) => { if (handlers.get(event) === fn) handlers.delete(event); },
    forceRedraw: vi.fn(),
    viewport: {
    getZoom: () => 0.00001, getCenter: () => ({ x: 0, y: 0 }),
  }, isAnimating: () => true };
  const scenes = { id: 1 }, sprites = { id: 2, atlas: [{ image: {} }] };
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
  return { viewer, handlers, items, overlay, fallback, draw, ctx, canvas, scenes, sprites,
    idle(time = 12) {
      const callback = idle; idle = undefined;
      callback?.({ didTimeout: false, timeRemaining: () => time });
    } };
}

it('uses the sprite pass on both OSD boundary frames and repaints a settled camera exactly', () => {
  const f = fixture();
  f.viewer.isAnimating = () => false;
  f.handlers.get('animation-start')!();
  f.draw();
  f.viewer.isAnimating = () => true;
  f.draw();
  f.viewer.isAnimating = () => false;
  f.draw();
  expect(f.fallback).not.toHaveBeenCalled();
  expect(gl.draw).toHaveBeenCalledTimes(6);
  f.handlers.get('animation-finish')!();
  expect(f.viewer.forceRedraw).toHaveBeenCalledOnce();
  f.handlers.get('animation-start')!();
  f.draw();
  expect(f.fallback).not.toHaveBeenCalled();
  f.handlers.get('animation-finish')!();
  f.draw();
  expect(f.fallback).toHaveBeenCalledTimes(2);
  expect(gl.surface.style.visibility).toBe('hidden');
  f.overlay.destroy();
  expect(f.handlers.size).toBe(0);
});

it('uses the opening bitmap only at its exact camera, even during an OSD layer animation', () => {
  const f = fixture();
  const exact = vi.fn(() => true);
  Object.assign(f.items[1].source, { hasMarkerFrame: exact });
  f.handlers.get('animation-start')!();
  f.draw();
  expect(exact).toHaveBeenCalledWith(f.ctx, f.items[1], f.viewer.viewport);
  expect(f.fallback).toHaveBeenCalledTimes(2);
  expect(gl.draw).not.toHaveBeenCalled();
  f.idle(.5);
  for (const item of f.items) expect(item.source.navigationBatch).not.toHaveBeenCalled();
  exact.mockReturnValue(false);
  f.draw();
  f.idle();
  for (const item of f.items) expect(item.source.navigationBatch).toHaveBeenCalledOnce();
  expect(gl.draw).toHaveBeenCalledTimes(2);
  expect(gl.surface.style.visibility).toBe('visible');
  f.overlay.reset();
  exact.mockReturnValue(true);
  f.draw();
  f.idle();
  for (const item of f.items) expect(item.source.navigationBatch).toHaveBeenCalledTimes(2);
  f.overlay.reset();
  f.draw();
  f.overlay.destroy();
  f.idle();
  for (const item of f.items) expect(item.source.navigationBatch).toHaveBeenCalledTimes(2);
});

it('keeps both layers projected until their new camera is ready, even across a temporary terrain gap', () => {
  const f = fixture();
  const markers = vi.fn(() => true), scenes = vi.fn(() => false);
  Object.assign(f.items[1].source, { prepareMarkerFrame: markers });
  Object.assign(f.items[0].source, { prepareSceneFrame: scenes });
  const scratch = { canvas: f.canvas } as unknown as OffscreenCanvasRenderingContext2D;
  const native = vi.fn();
  const draw = () => f.overlay.draw(f.ctx, f.items, () => {
    for (const item of f.items) drawNavigationSprites(f.ctx, item.source);
  }, native, scratch);
  f.viewer.isAnimating = () => false;
  f.overlay.reset();
  f.handlers.get('animation-start')!();
  draw();
  expect(markers).not.toHaveBeenCalled();
  f.handlers.get('animation-finish')!();
  expect(markers).toHaveBeenCalledOnce();
  expect(scenes).toHaveBeenCalledWith(scratch, f.items[0], f.viewer.viewport, true);
  expect(f.viewer.forceRedraw).not.toHaveBeenCalled();
  draw();
  expect(gl.surface.style.visibility).toBe('visible');
  markers.mockReturnValue(false);
  scenes.mockReturnValue(true);
  draw();
  expect(native).not.toHaveBeenCalled();
  scenes.mockReturnValue(false);
  draw();
  expect(native).toHaveBeenCalledOnce();
  expect(gl.surface.style.visibility).toBe('hidden');
  f.overlay.destroy();
});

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

function projectedFixture() {
  const f = fixture();
  vi.stubGlobal('devicePixelRatio', 1);
  const osd = { pixelDensityRatio: 1 };
  vi.stubGlobal('OpenSeadragon', osd);
  f.canvas.width = 3840; f.canvas.height = 2082;
  const camera = { x: 1000, y: 200 };
  Object.assign(f.viewer.viewport, { pixelFromPoint: (p: object) => p });
  for (const [i, item] of f.items.entries()) {
    Object.assign(item.source, { width: 20000, height: 10000 });
    Object.assign(item, { imageToViewportCoordinates: (x: number, y: number) => ({
      x: camera.x + i * 100 + x / 20, y: camera.y + i * 50 + y / 20,
    }) });
  }
  Object.assign(f.scenes, { vertices: new Float32Array([30, 20, 12, 9, 0, 0, 12, 9]) });
  // The rotated marker starts at x=800, outside both source rectangles.
  Object.assign(f.sprites, { vertices: new Float32Array([-4000, 3000, 200, 4200, 0, 0, -200, 4200]) });
  return { ...f, osd, camera };
}

it('covers both sources and rotated outliers while panning, copying and taking snapshots', () => {
  const f = projectedFixture();
  f.draw();
  expect(gl.surface.style).toMatchObject({ width: '1344px', height: '576px', transform: 'translate(778px,187px)' });
  f.overlay.snapshot(f.ctx);
  expect(f.ctx.drawImage).toHaveBeenLastCalledWith(gl.surface, 778, 187);
  f.camera.x += 17;
  f.draw(true);
  expect(gl.draw.mock.calls.slice(-2).map(row => row[2])).toEqual(['copy', 'first']);
  expect(gl.surface.style).toMatchObject({ transform: 'translate(795px,187px)' });
  f.overlay.snapshot(f.ctx);
  expect(f.ctx.drawImage).toHaveBeenLastCalledWith(gl.surface, 795, 187);
  f.camera.x = 70;
  f.draw();
  f.overlay.snapshot(f.ctx);
  expect(f.ctx.drawImage).toHaveBeenLastCalledWith(gl.surface, 0, 187);
  expect(f.fallback).not.toHaveBeenCalled();
  f.overlay.destroy();
});

it('returns to the full overlay on density changes and hides a failed bounded pass', () => {
  const f = projectedFixture();
  f.draw();
  f.osd.pixelDensityRatio = 1.25;
  f.draw();
  expect(gl.surface.style).toMatchObject({ width: '100%', height: '100%', transform: '' });
  f.overlay.snapshot(f.ctx);
  expect(f.ctx.drawImage).toHaveBeenCalledWith(gl.surface, 0, 0);
  f.osd.pixelDensityRatio = 1;
  f.draw();
  vi.stubGlobal('devicePixelRatio', 2);
  f.draw();
  expect(gl.surface.style).toMatchObject({ width: '100%', height: '100%', transform: '' });
  vi.stubGlobal('devicePixelRatio', 1);
  gl.draw.mockReturnValueOnce(true).mockReturnValueOnce(false);
  f.draw();
  expect(f.fallback.mock.calls.slice(-2)).toEqual(f.items.map(i => [i.source]));
  expect(gl.surface.style.visibility).toBe('hidden');
  f.overlay.snapshot(f.ctx);
  expect(f.ctx.drawImage).toHaveBeenCalledOnce();
  f.overlay.destroy();
});

it('keeps native edges above scenes and below markers', () => {
  const f = fixture();
  f.draw(true);
  expect(gl.draw.mock.calls).toEqual([[f.ctx, f.scenes, 'copy'], [f.ctx, f.sprites, 'first']]);
  f.overlay.destroy();
});

it('uses the current device matrix for sparse edge uploads and replays the full painter on failure', () => {
  const f = fixture();
  const matrix = { a: .125, b: 0, c: 0, d: .125, e: 10.4, f: 22.2 };
  Object.assign(f.ctx, { getTransform: () => matrix, imageSmoothingEnabled: true });
  const image = {} as ImageBitmap, pixels = {} as ImageData;
  const scratch = {
    canvas: { width: f.canvas.width, height: f.canvas.height }, isContextLost: () => false,
    save: vi.fn(), restore: vi.fn(), resetTransform: vi.fn(), setTransform: vi.fn(),
    clearRect: vi.fn(), drawImage: vi.fn(), getImageData: vi.fn(() => pixels),
  };
  const native = vi.fn();
  const frame = () => f.overlay.draw(f.ctx, f.items, () => {
    const scene = f.items[0].source;
    const paint = navigationEdgePainter(f.ctx, scene);
    expect(drawNavigationSprites(f.ctx, scene, !paint)).toBe(true);
    paint?.(image, -16, 40, 2048);
    drawNavigationSprites(f.ctx, f.items[1].source);
  }, native, scratch as unknown as OffscreenCanvasRenderingContext2D);
  gl.paintPatch.mockReturnValue(true);
  frame();
  expect(scratch.setTransform).toHaveBeenCalledWith(matrix);
  expect(scratch.clearRect).toHaveBeenCalledWith(7, 26, 258, 258);
  expect(scratch.getImageData).toHaveBeenCalledWith(7, 26, 258, 258);
  expect(gl.paintPatch).toHaveBeenCalledWith(f.ctx, pixels, 7, 26);
  expect(gl.draw.mock.calls.map(row => row[2])).toEqual(['first', 'over']);
  expect(native).not.toHaveBeenCalled();
  gl.paintPatch.mockReturnValue(false);
  frame();
  expect(native).toHaveBeenCalledOnce();
  expect(gl.surface.style.visibility).toBe('hidden');
  expect(scratch.restore).toHaveBeenCalledTimes(2);
  scratch.canvas.width--;
  frame();
  scratch.canvas.width++;
  scratch.isContextLost = () => true;
  frame();
  expect(gl.paintPatch).toHaveBeenCalledTimes(2);
  expect(gl.draw.mock.calls.slice(-4).map(row => row[2])).toEqual(['copy', 'first', 'copy', 'first']);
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
  expect(gl.prepare).toHaveBeenCalledOnce();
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
  f.items[1].source = { navigationBatch: vi.fn(() => ({ id: 3, atlas: [{ image: {} }] })) };
  f.draw();
  expect(gl.release.mock.calls).toEqual([[f.scenes], [f.sprites]]);
  expect(f.items[1].source.navigationBatch).not.toHaveBeenCalled();
  f.overlay.destroy();
});

it('retires the old layer on replacement and uses Canvas on close zooms, clipped or translucent layers', () => {
  const f = fixture();
  f.draw(); f.idle();
  expect(gl.prepare).toHaveBeenCalledOnce();
  f.items[1].source.navigationBatch.mockReturnValue({ id: 3, atlas: [{ image: {} }] });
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

it('slices stationary uploads by the available idle budget and cancels unfinished work', () => {
  const f = fixture();
  f.viewer.isAnimating = () => false;
  gl.prepare.mockReturnValueOnce(undefined);
  f.draw();
  f.idle(.5);
  expect(gl.prepare).not.toHaveBeenCalled();
  f.idle();
  expect(gl.prepare.mock.calls[0]).toEqual([f.scenes, expect.any(Function)]);
  f.idle(); f.idle(); f.idle();
  expect(gl.prepare.mock.calls.map(call => call[0])).toEqual([f.scenes, f.scenes, f.sprites]);
  f.items[1].source.navigationBatch.mockReturnValue({ id: 3, atlas: [{ image: {} }] });
  f.draw(); f.idle();
  f.overlay.destroy(); f.idle();
  expect(gl.prepare).toHaveBeenCalledTimes(4);
  expect(gl.release).toHaveBeenCalledTimes(4);
});

it('only batches a wide footprint, including at fractional zoom and on a larger screen', () => {
  const f = fixture();
  const regular = vi.fn(), reduced = vi.fn();
  const at = (scale: number) => {
    f.viewer.viewport.getZoom = () => scale / f.canvas.width;
    f.overlay.draw(f.ctx, f.items, regular, reduced);
  };
  at(.5001);
  expect(regular).toHaveBeenCalledOnce();
  at(.5); at(.1501); at(.1499); at(.105);
  expect(reduced).toHaveBeenCalledTimes(4);
  expect(regular).toHaveBeenCalledOnce();
  f.canvas.width = 3840; f.canvas.height = 2082;
  at(.1499);
  expect(regular).toHaveBeenCalledTimes(2);
  expect(reduced).toHaveBeenCalledTimes(4);
  f.viewer.isAnimating = () => false;
  at(.1499);
  expect(reduced).toHaveBeenCalledTimes(5);
  // At 4K this camera still contains more than 96 million world
  // pixels. Keep both batches on the GPU during the wheel burst.
  f.viewer.isAnimating = () => true;
  regular.mockImplementation(() => {
    for (const { source } of f.items) expect(drawNavigationSprites(f.ctx, source)).toBe(true);
  });
  at(.2);
  expect(gl.surface.style.visibility).toBe('visible');
  expect(reduced).toHaveBeenCalledTimes(5);
  at(.3);
  expect(gl.surface.style.visibility).toBe('hidden');
  expect(reduced).toHaveBeenCalledTimes(6);
  f.overlay.destroy();
});

it('keeps the exact reduced painter available without WebGL batches or an idle scheduler', () => {
  const f = fixture();
  vi.stubGlobal('requestIdleCallback', undefined);
  const regular = vi.fn(), reduced = vi.fn();
  Object.assign(f.items[1].source, { navigationBatch: undefined });
  f.overlay.draw(f.ctx, f.items, regular, reduced);
  expect(regular).not.toHaveBeenCalled();
  expect(reduced).toHaveBeenCalledOnce();
  f.overlay.destroy();
});

it('places the border before both sprite batches and only hides an empty original surface', () => {
  const f = fixture(), image = {} as ImageData, exact = vi.fn();
  const patch = { canvas: { width: 80, height: 80 }, getImageData: vi.fn(() => image) };
  const frame = (copy = false, missing = false) => f.overlay.draw(f.ctx, f.items, () => {
    const scene = f.items[0].source;
    if (!copy) navigationBorderPainter(f.ctx, scene)?.(missing ? undefined : patch as any, -2, 5);
    drawNavigationSprites(f.ctx, scene, copy);
    drawNavigationSprites(f.ctx, f.items[1].source);
  }, exact, undefined, true);
  gl.paintPatch.mockReturnValue(true);
  frame();
  expect(gl.paintPatch).toHaveBeenCalledWith(f.ctx, image, -2, 5, 'first');
  expect(gl.draw.mock.calls.map(row => row[2])).toEqual(['over', 'over']);
  expect(f.canvas.style.visibility).toBe('hidden');
  frame(true);
  expect(f.canvas.style.visibility).toBe('visible');
  frame();
  frame(false, true);
  expect(f.canvas.style.visibility).toBe('visible');
  gl.paintPatch.mockReturnValueOnce(false);
  frame();
  expect(exact).toHaveBeenCalledOnce();
  expect(f.canvas.style.visibility).toBe('visible');
  frame();
  f.overlay.draw(f.ctx, f.items, () => drawNavigationSprites(f.ctx, f.items[1].source), exact, undefined, true);
  expect(f.canvas.style.visibility).toBe('visible');
  frame();
  f.overlay.destroy();
  expect(f.canvas.style.visibility).toBe('visible');
});
