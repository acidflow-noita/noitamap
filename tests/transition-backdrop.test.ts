import { afterEach, expect, it, vi } from 'vitest';
import { beginTransitionBackdrop, installTransitionBackdrop, synchronizeSky } from '../src/telescope/transition-backdrop';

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
