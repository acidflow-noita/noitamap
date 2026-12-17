import { afterEach, expect, it, vi } from 'vitest';
import { beginTransitionBackdrop, installTransitionBackdrop } from '../src/telescope/transition-backdrop';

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
  const viewer = { drawer };
  installTransitionBackdrop(viewer);
  const controller = new AbortController();
  const release = beginTransitionBackdrop({ viewer }, controller.signal)!;
  return { item, tile, area, canvas, drawer, draw, viewer, controller, release };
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
