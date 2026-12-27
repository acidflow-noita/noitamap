import { afterEach, expect, it, vi } from 'vitest';
import { beginTransitionBackdrop, installTransitionBackdrop, prepareTransitionBase, synchronizeSky } from '../src/telescope/transition-backdrop';

afterEach(() => vi.restoreAllMocks());

function fixture(duration = 12) {
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const canvas = Object.assign(new EventTarget(), { width: 1920, height: 1080 });
  const area = { x: -100, y: 20, width: 1920, height: 1080 };
  const pixels = {};
  const tile = { loaded: true, opacity: 1, processing: false, cacheKey: 'v2',
    position: { x: 0, y: 0 }, size: { x: 512, y: 512 } };
  const item = {
    source: { __staticBackground: true }, opacity: 1, lastDrawn: [{ tile }],
    getRotation: () => 0, getDrawArea: () => area, getFullyLoaded: vi.fn(() => true),
    getTilesToDraw: vi.fn(() => item.lastDrawn),
  };
  const draw = vi.fn(() => { now += duration; });
  const drawer = {
    canvas, draw: draw as (items: any[]) => void, getType: () => 'canvas',
    context: { imageSmoothingEnabled: false, isContextLost: vi.fn(() => false) },
    viewport: { getRotation: () => 0, getFlip: () => false, getZoom: () => 1, getBounds: () => area },
    getDataToDraw: vi.fn(() => pixels), _calculateCanvasSize: () => ({ x: 1920, y: 1080 }),
    _drawTiles: vi.fn(),
  };
  const events = new EventTarget();
  const viewer = { drawer, addHandler: events.addEventListener.bind(events),
    removeHandler: events.removeEventListener.bind(events) };
  installTransitionBackdrop(viewer);
  const controller = new AbortController();
  const release = beginTransitionBackdrop({ viewer }, controller.signal)!;
  return { item, tile, area, canvas, drawer, draw, viewer, controller, release, events };
}

it('retains only the current canvas while new layers are invisible and still services the pending viewport', () => {
  const { drawer, draw, item, release } = fixture();
  const pending = { source: { waitingForTerrain: () => true }, opacity: 1 };
  const sky = { ...item, source: { __seededSkyDetail: true }, opacity: 0 };
  drawer.draw([item]);
  drawer.draw([item, sky, pending]);
  expect(draw).toHaveBeenCalledOnce();
  expect(item.getTilesToDraw).toHaveBeenCalledOnce();
  expect(drawer._drawTiles).toHaveBeenCalledExactlyOnceWith(pending);
  sky.opacity = 1;
  drawer.draw([item, sky, pending]);
  expect(draw).toHaveBeenCalledTimes(2);
  drawer.draw([item, sky, pending]);
  expect(draw).toHaveBeenCalledTimes(2);
  pending.source.waitingForTerrain = () => false;
  drawer.draw([item, sky, pending]);
  expect(draw).toHaveBeenCalledTimes(3);
  release();
  drawer.draw([item]);
  drawer.draw([item]);
  expect(draw).toHaveBeenCalledTimes(5);
});

it.each(['pan', 'tile', 'position', 'pixels', 'opacity', 'loading', 'resize', 'restore', 'lost', 'abort', 'other layer'])(
  'repaints after a change to %s', reason => {
    const { drawer, draw, item, tile, area, canvas, controller } = fixture();
    drawer.draw([item]);
    drawer.draw([item]);
    expect(draw).toHaveBeenCalledOnce();
    const items: any[] = [item];
    switch (reason) {
      case 'pan': area.x += 0.0001; break;
      case 'tile': item.lastDrawn = [{ tile: { ...tile } }]; break;
      case 'position': tile.position.y -= 0.25; break;
      case 'pixels': drawer.getDataToDraw.mockReturnValue({}); break;
      case 'opacity': tile.opacity = 0.99; break;
      case 'loading': item.getFullyLoaded.mockReturnValue(false); break;
      case 'resize': canvas.width = 960; break;
      case 'restore': canvas.dispatchEvent(new Event('contextrestored')); break;
      case 'lost': drawer.context.isContextLost.mockReturnValue(true); break;
      case 'abort': controller.abort(); break;
      case 'other layer': items.push({ opacity: 1, source: { __bakedDzi: true } }); break;
    }
    drawer.draw(items);
    expect(draw).toHaveBeenCalledTimes(2);
  },
);

it.each(['texture', 'bounds', 'alpha', 'shape', 'clip', 'background', 'replacement', 'waiting'])(
  'reuses only a fixed, fully painted biome backdrop and retires it on %s changes', reason => {
    const { drawer, draw, item, tile } = fixture();
    const bounds = { x: -12, y: 1, width: 35, height: 72 };
    const source = { __biomeBg: true, __drawViewport: vi.fn(), canReuseBiomePixels: vi.fn(() => true) };
    const layer = { ...item, source, lastDrawn: [], getTilesToDraw: vi.fn(() => []),
      getBounds: vi.fn(() => bounds), getClip: vi.fn((): object | null => null) };
    const pending = { source: { waitingForTerrain: vi.fn(() => true) }, opacity: 1 };
    const stack = [item, layer, pending];
    drawer.draw(stack);
    drawer.draw(stack);
    expect(draw).toHaveBeenCalledOnce();
    expect(layer.getTilesToDraw).not.toHaveBeenCalled();
    expect(drawer._drawTiles).toHaveBeenCalledExactlyOnceWith(pending);
    switch (reason) {
      case 'texture': source.canReuseBiomePixels.mockReturnValue(false); break;
      case 'bounds': bounds.x -= 0.125; break;
      case 'alpha': layer.opacity = 0.8; break;
      case 'shape': source.__drawViewport = vi.fn(); break;
      case 'clip': layer.getClip.mockReturnValue(bounds); break;
      case 'background': tile.cacheKey = 'v3'; break;
      case 'replacement': layer.source = { ...source }; break;
      case 'waiting': pending.source.waitingForTerrain.mockReturnValue(false); break;
    }
    drawer.draw(stack);
    expect(draw).toHaveBeenCalledTimes(2);
  },
);

it('never infers an immutable biome pack from an empty tile list', () => {
  const { drawer, draw, item } = fixture();
  const layer = { ...item, source: { __biomeBg: true }, lastDrawn: [] };
  drawer.draw([item, layer]);
  drawer.draw([item, layer]);
  expect(draw).toHaveBeenCalledTimes(2);
});

it('never carries pixels between requests or between the terrain and foreground canvases', () => {
  const { drawer, draw, item, viewer, release } = fixture();
  drawer.draw([item]);
  const next = beginTransitionBackdrop(viewer, new AbortController().signal)!;
  release();
  drawer.draw([item]);
  drawer.draw([item]);
  expect(draw).toHaveBeenCalledTimes(2);
  drawer.draw.call(Object.create(drawer), [item]);
  drawer.draw([item]);
  expect(draw).toHaveBeenCalledTimes(4);
  next();
});

it('leaves cheap background paints on the original path', () => {
  const { drawer, draw, item } = fixture(1);
  drawer.draw([item]);
  drawer.draw([item]);
  expect(draw).toHaveBeenCalledTimes(2);
  expect(drawer.getDataToDraw).not.toHaveBeenCalled();
});

it.each(['terrain-frame-ready', 'viewport-change', 'finish', 'timeout'])(
  'releases a ready sky once on %s, only over an already visible sky', reason => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { viewer, events, drawer, item, release } = fixture();
      const publish = vi.fn(() => expect(synchronizeSky(viewer, publish)).toBe(false));
      expect(synchronizeSky(viewer, publish)).toBe(false);
      drawer.draw([item]);
      expect(synchronizeSky(viewer, publish)).toBe(false);
      drawer.draw([item, { ...item, source: { __seededSkyDetail: true } }]);
      expect(synchronizeSky(viewer, publish)).toBe(true);
      expect(publish).not.toHaveBeenCalled();
      if (reason === 'finish') release();
      else if (reason === 'timeout') vi.advanceTimersByTime(300);
      else events.dispatchEvent(new Event(reason));
      expect(publish).toHaveBeenCalledOnce();
      events.dispatchEvent(new Event('terrain-frame-ready'));
      release();
      expect(vi.getTimerCount()).toBe(0);
      expect(publish).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  },
);

it.each(['abort', 'supersede'])('discards a pending sky on %s', reason => {
  const { viewer, drawer, item, events, controller, release } = fixture();
  const publish = vi.fn();
  const layers = [item, { ...item, source: { __seededSkyDetail: true } }];
  drawer.draw(layers);
  expect(synchronizeSky(viewer, publish)).toBe(true);
  if (reason === 'abort') controller.abort();
  const next = beginTransitionBackdrop(viewer, new AbortController().signal)!;
  release();
  expect(synchronizeSky(viewer, publish)).toBe(false);
  drawer.draw(layers);
  const latest = vi.fn();
  expect(synchronizeSky(viewer, latest)).toBe(true);
  events.dispatchEvent(new Event('terrain-frame-ready'));
  next();
  expect(latest).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
});

it('keeps split motion frames out of the static cache and retires them on the next paint', () => {
  const { viewer, drawer, item, draw } = fixture();
  const forceRedraw = vi.fn();
  Object.assign(viewer, { forceRedraw });
  const underlay = { draw: vi.fn(), visible: true, destroy: vi.fn() };
  const stop = beginTransitionBackdrop(viewer, new AbortController().signal, () => underlay)!;
  drawer.draw([item]);
  drawer.draw([item]);
  expect(underlay.draw).toHaveBeenCalledTimes(2);
  expect(item.getTilesToDraw).not.toHaveBeenCalled();
  stop();
  expect(forceRedraw).toHaveBeenCalledOnce();
  expect(underlay.destroy).not.toHaveBeenCalled();
  drawer.draw([item]);
  expect(draw).toHaveBeenCalledOnce();
  expect(underlay.destroy).toHaveBeenCalledOnce();
});

it('disposes the transition once when the live terrain drawer takes over', () => {
  const { viewer, drawer, item, events } = fixture();
  const underlay = { draw: vi.fn(), visible: true, destroy: vi.fn() };
  const stop = beginTransitionBackdrop(viewer, new AbortController().signal, () => underlay)!;
  drawer.draw([item]);
  drawer.draw.call(Object.create(drawer), [item]);
  stop();
  events.dispatchEvent(new Event('before-destroy'));
  expect(underlay.draw).toHaveBeenCalledOnce();
  expect(underlay.destroy).toHaveBeenCalledOnce();
});

function transitionLayers() {
  const f = fixture();
  const neutral = { ...f.item, source: { __seededSkyOverview: true } };
  const oldSky = { ...f.item, source: { __seededSkyOverview: true, __seededSkyDetail: true }, compositeOperation: 'lighter' };
  const sky = { ...oldSky, source: { ...oldSky.source } };
  const hidden = { ...oldSky, opacity: 0 };
  const entrance = { source: { __pixelScenes: true }, opacity: 1 };
  const target = Object.assign(Object.create(f.drawer), {
    canvas: Object.assign(new EventTarget(), { width: 1920, height: 1080 }),
    context: { imageSmoothingEnabled: false, isContextLost: vi.fn(() => false) },
    _drawTiles: vi.fn(),
  });
  const before = [neutral, f.item, oldSky];
  const next = [neutral, f.item, hidden, sky, entrance];
  Object.assign(f.drawer.viewport, { getCenter: () => ({ x: 0, y: 1 }) });
  f.drawer.draw(before);
  const stage = () => prepareTransitionBase(f.drawer, target, before);
  return { ...f, target, next, before, neutral, sky, entrance, stage };
}

it('paints only neutral pixels on the detached lower canvas and always draws the actual sky and entrance', () => {
  const f = transitionLayers();
  const publish = vi.fn();
  expect(synchronizeSky(f.viewer, publish)).toBe(true);
  f.stage(); f.stage();
  expect(f.draw).toHaveBeenCalledTimes(2);
  expect(f.draw.mock.contexts[1]).toBe(f.target);
  expect(f.draw).toHaveBeenLastCalledWith([f.neutral, f.item]);
  expect(f.target._drawTiles).not.toHaveBeenCalled();
  f.drawer.draw(f.before);
  expect(publish).not.toHaveBeenCalled();
  f.events.dispatchEvent(new Event('terrain-frame-ready'));
  expect(publish).toHaveBeenCalledOnce();
  f.drawer.draw.call(f.target, f.next);
  expect(f.target._drawTiles.mock.calls).toEqual([[f.sky], [f.entrance]]);
  expect(f.draw).toHaveBeenCalledTimes(2);
  f.drawer.draw.call(f.target, f.next);
  expect(f.draw).toHaveBeenCalledTimes(3);
  expect(f.draw).toHaveBeenLastCalledWith(f.next);
  f.release();
});

it.each(['changed pixels', 'changed tile', 'changed crop', 'pending tile', 'changed camera', 'resized',
  'restore', 'lost', 'loss event', 'blend', 'replacement', 'other target', 'abort', 'new request', 'end', 'order', 'partial'])(
  'falls back to the complete OSD pass after %s', reason => {
    const f = transitionLayers();
    f.stage();
    expect(f.draw).toHaveBeenCalledTimes(2);
    let next = f.next, target = f.target;
    switch (reason) {
      case 'changed pixels': f.drawer.getDataToDraw.mockReturnValue({}); break;
      case 'changed tile': f.tile.cacheKey = 'new'; break;
      case 'changed crop': Object.assign(f.tile, { sourceBounds: { width: 321 } }); break;
      case 'pending tile': f.tile.processing = true; break;
      case 'changed camera': f.area.x += 0.02; break;
      case 'resized': target.canvas.width++; break;
      case 'restore': target.canvas.dispatchEvent(new Event('contextrestored')); break;
      case 'loss event': target.canvas.dispatchEvent(new Event('contextlost')); break;
      case 'lost': target.context.isContextLost.mockReturnValue(true); break;
      case 'blend': Object.assign(f.item, { compositeOperation: 'lighter' }); break;
      case 'replacement': f.neutral.source = { ...f.neutral.source }; break;
      case 'other target': target = Object.create(target); break;
      case 'abort': f.controller.abort(); break;
      case 'new request': beginTransitionBackdrop(f.viewer, new AbortController().signal); break;
      case 'end': f.release(); break;
      case 'order': next = [f.item, f.neutral, f.sky]; break;
      case 'partial': f.item.opacity = 0.75; break;
    }
    f.drawer.draw.call(target, next);
    expect(f.draw).toHaveBeenCalledTimes(3);
    expect(f.draw).toHaveBeenLastCalledWith(next);
    expect(f.target._drawTiles).not.toHaveBeenCalled();
    f.release();
  });

it.each(['attached', 'moving', 'missing', 'overlay', 'retired', 'wrong size'])(
  'leaves the detached painter untouched when %s', reason => {
    const f = transitionLayers();
    switch (reason) {
      case 'attached': f.target.canvas.parentElement = {}; break;
      case 'moving': Object.assign(f.drawer.viewport, { getCenter: (current: boolean) => ({ x: current ? 1 : 0, y: 0 }) }); break;
      case 'missing': f.item.getFullyLoaded.mockReturnValue(false); break;
      case 'overlay': Object.assign(f.item.source, { __drawViewport() {} }); break;
      case 'retired': f.release(); break;
      case 'wrong size': f.canvas.width = 310; break;
    }
    f.stage();
    expect(f.draw).toHaveBeenCalledOnce();
    f.release();
  });

it('does not retain any partial state if optional detached drawing fails', () => {
  const f = transitionLayers();
  f.draw.mockImplementationOnce(() => { throw new Error('allocation unavailable'); });
  expect(f.stage).not.toThrow();
  f.drawer.draw.call(f.target, f.next);
  expect(f.draw).toHaveBeenLastCalledWith(f.next);
  expect(f.target._drawTiles).not.toHaveBeenCalled();
  f.release();
});
