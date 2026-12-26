// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createCanvas } from '@napi-rs/canvas';
import { NavigationUnderlay } from '../src/telescope/navigation-underlay';
import { FilteredTiles } from '../src/telescope/filtered-tiles';
import { NearestTiles } from '../src/telescope/nearest-tiles';

const filtered = vi.hoisted(() => vi.fn(() => false));
vi.mock('../src/telescope/navigation-sprite-shaders', () => ({ filtersReducedImages: filtered }));

beforeEach(() => {
  filtered.mockReturnValue(false);
  vi.stubGlobal('OpenSeadragon', { pixelDensityRatio: 1 });
  vi.stubGlobal('CSS', { supports: () => true });
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(w: number, h: number) { return createCanvas(w, h); }
  });
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture() {
  let clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  const background = document.createElement('canvas'), sky = document.createElement('canvas');
  background.width = sky.width = 1920;
  background.height = sky.height = 1002;
  document.body.append(background);
  const ctx = { save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), rect: vi.fn(), clip: vi.fn(),
    translate: vi.fn(), drawImage: vi.fn(), isContextLost: () => false };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as any);
  const zoom = 2 ** -16.85;
  const viewer = { isAnimating: () => true, forceRedraw: vi.fn(), addHandler: vi.fn(), removeHandler: vi.fn() };
  const viewport = { getFlip: () => false, getRotation: () => 0, getCenter: () => ({ x: 0, y: 0 }),
    getZoom: (current: boolean) => current ? zoom : zoom * 1.02 };
  const tile = { loaded: true, level: 12, opacity: 1,
    position: { x: -3.33, y: 10.1 }, size: { x: 266.36, y: 266.36 } };
  const source = { tileOverlap: 2, getLevelScale: () => 1 / 32,
    getTileWidth: () => 512, getTileHeight: () => 512 };
  const base = { opacity: 1, lastDrawn: [{ tile }], getDrawArea: () => ({}), getFullyLoaded: () => true };
  const capture = { ...base, source: { ...source, __staticBackground: true } };
  const items = [
    { ...base, source: { ...source, __seededSkyOverview: true } }, capture,
    { ...base, source: { __seededSkyDetail: true }, compositeOperation: 'lighter' },
    { source: { __biomeBg: true, __drawViewport() {} } },
  ];
  const originalTile = vi.fn(), beforeTile = vi.fn(), pixels = createCanvas(516, 516);
  const below = { viewport, viewer, sketchCanvas: sky, sketchContext: {}, _drawTile: originalTile,
    getDataToDraw: () => ({ canvas: pixels }), _raiseTileDrawingEvent: beforeTile,
    _calculateCanvasSize: () => ({ x: background.width, y: background.height }) };
  const pass = new NavigationUnderlay(below, background);
  let cost = 26;
  const render = vi.fn(function(this: any, list: any[]) {
    if (this === below) { clock += cost; return; }
    const canvas = this._renderingTarget;
    Object.defineProperty(this, 'canvas', { value: canvas, configurable: true });
    canvas.width = background.width; canvas.height = background.height;
    this._drawTile(tile, capture, false);
    this._drawTile(tile, list[2], true);
    this.blendSketch({ compositeOperation: 'lighter', bounds: { x: -100, y: 0, width: 2100, height: 400 } });
  });
  return { pass, ctx, sky, items, below, viewer, capture, background, render, originalTile, beforeTile,
    draw: () => pass.draw(items, render), cost: (next: number) => { cost = next; } };
}

it('only splits repeated expensive moving captures, preserves OSD tile events and restores at rest', () => {
  const f = fixture();
  f.cost(3); f.draw(); f.draw(); f.draw();
  expect(f.pass.visible).toBe(false);
  f.cost(25); f.draw(); f.draw();
  expect(f.pass.visible).toBe(false);
  f.render.mockClear();
  f.draw();
  expect(f.pass.visible).toBe(true);
  expect(f.render.mock.calls.map(([items]) => items.length)).toEqual([3, 1]);
  expect(f.originalTile).toHaveBeenCalledOnce();
  expect(f.beforeTile).toHaveBeenCalledOnce();
  expect(f.sky.style.clipPath).toBe('inset(0px 0px 602px 0px)');
  const output = { save: vi.fn(), restore: vi.fn(), drawImage: vi.fn() };
  f.pass.snapshot(output as any);
  expect(output.drawImage).toHaveBeenCalledTimes(2);
  expect(output.drawImage.mock.calls[1][0]).toBe(f.sky);
  const canvas = output.drawImage.mock.calls[0][0];
  f.viewer.isAnimating = () => false;
  f.draw();
  expect(f.pass.visible).toBe(false);
  expect(f.render.mock.calls.at(-1)?.[0]).toBe(f.items);
  f.pass.clear();
  expect(canvas.width).toBe(0);
  expect(f.sky.width).toBe(1920);
  expect(f.sky.parentElement).toBeNull();
  canvas.dispatchEvent(new Event('contextrestored'));
  expect(f.viewer.forceRedraw).not.toHaveBeenCalled();
});

it('never reuses a stale preview across loading, mixed layers, lost contexts or a resize', () => {
  const f = fixture(); f.draw(); f.draw(); f.draw();
  expect(f.pass.visible).toBe(true);
  const canvas = f.background.previousElementSibling!.firstElementChild!;
  f.capture.getFullyLoaded = () => false; f.draw();
  expect(f.pass.visible).toBe(false);
  f.capture.getFullyLoaded = () => true; f.draw();
  expect(f.pass.visible).toBe(true);
  f.capture.lastDrawn.push({ tile: { ...f.capture.lastDrawn[0].tile, level: 11 } });
  f.draw(); expect(f.pass.visible).toBe(false);
  f.capture.lastDrawn.pop(); f.draw(); expect(f.pass.visible).toBe(true);
  f.ctx.isContextLost = () => true; f.draw(); expect(f.pass.visible).toBe(false);
  f.ctx.isContextLost = () => false;
  canvas.dispatchEvent(new Event('contextrestored'));
  expect(f.viewer.forceRedraw).toHaveBeenCalledOnce();
  f.draw(); expect(f.pass.visible).toBe(false);
  f.draw(); f.draw(); expect(f.pass.visible).toBe(true);
  f.items.push({ source: {} } as any);
  f.draw(); expect(f.pass.visible).toBe(false);
  f.items.pop();
  f.background.width = 4096; f.background.height = 4096;
  f.draw(); expect(f.pass.visible).toBe(false);
  expect(f.sky.parentElement).toBeNull();
});

it.each(['small', 'filtered at rest', 'unsupported', 'dense ties', 'flipped', 'clipped'])('keeps ordinary drawing for a %s view', mode => {
  const f = fixture();
  if (mode === 'small') f.background.width = 780;
  if (mode === 'filtered at rest') filtered.mockReturnValue(true);
  if (mode === 'unsupported') vi.stubGlobal('CSS', undefined);
  if (mode === 'dense ties') f.capture.source.getLevelScale = () => f.below.viewport.getZoom(true) * f.background.width;
  if (mode === 'flipped') f.below.viewport.getFlip = () => true;
  if (mode === 'clipped') Object.assign(f.capture, { getClip: () => ({}) });
  f.draw(); f.draw(); f.draw(); f.draw();
  expect(f.pass.visible).toBe(false);
  expect(f.render.mock.calls.every(([items]) => items === f.items)).toBe(true);
  expect(f.ctx.drawImage).not.toHaveBeenCalled();
});

it('keeps the filtered OSD painter during immediate movement and returns to the stationary surface', () => {
  const f = fixture();
  filtered.mockReturnValue(true);
  const change = f.viewer.addHandler.mock.calls.find(([event]) => event === 'viewport-change')![1];
  f.background.width = f.sky.width = 3840;
  f.background.height = f.sky.height = 2082;
  f.viewer.isAnimating = () => false;
  f.capture.getFullyLoaded = () => false;
  const zoom = f.below.viewport.getZoom(true);
  f.below.viewport.getZoom = () => zoom;
  f.cost(20);
  // A large filtered canvas splits on the first input, even if there
  // was no stationary frame to measure before the wheel event.
  change(); f.draw();
  expect(f.pass.visible).toBe(true);
  expect(f.pass.combined).toBe(false);
  expect(f.originalTile).toHaveBeenCalledTimes(2);
  expect(f.ctx.drawImage).not.toHaveBeenCalled();
  expect(f.sky.style.mixBlendMode).toBe('plus-lighter');
  f.draw();
  expect(f.pass.visible).toBe(false);
  expect(f.render.mock.calls.at(-1)?.[0]).toBe(f.items);
  f.pass.destroy();
  expect(f.viewer.removeHandler).toHaveBeenCalledWith('viewport-change', change);
});

it('keeps incoming sky and waiting terrain in draw order, and avoids the split underground', () => {
  const f = fixture();
  filtered.mockReturnValue(true);
  const change = f.viewer.addHandler.mock.calls.find(([event]) => event === 'viewport-change')![1];
  const sky = f.items[2];
  const waiting = { source: { waitingForTerrain: () => true } };
  f.items.splice(2, 0, { ...sky, opacity: 0 });
  f.items.push(waiting as any);
  for (let n = 0; n < 3; n++) { change(); f.draw(); }
  expect(f.pass.visible).toBe(true);
  expect(f.render.mock.calls.at(-2)?.[0]).toEqual([f.items[0], f.items[1], sky]);
  expect(f.render.mock.calls.at(-1)?.[0]).toEqual([f.items[4], waiting]);
  Object.assign(sky, { getDrawArea: () => undefined });
  change(); f.draw();
  expect(f.pass.visible).toBe(false);
  expect(f.render.mock.calls.at(-1)?.[0]).toBe(f.items);
  f.pass.destroy();
});

it('keeps the full drawer size while a smaller GPU surface moves and captures the sky after it', () => {
  const f = fixture(), canvas = document.createElement('canvas');
  filtered.mockReturnValue(true);
  vi.stubGlobal('WebGL2RenderingContext', class {});
  vi.stubGlobal('devicePixelRatio', 1);
  vi.spyOn(navigator, 'hardwareConcurrency', 'get').mockReturnValue(8);
  f.background.width = f.sky.width = 3840;
  f.background.height = f.sky.height = 2082;
  Object.assign(f.below, { context: f.ctx });
  const change = f.viewer.addHandler.mock.calls.find(([event]) => event === 'viewport-change')![1];
  const tiles = {
    canvas, width: 3840, height: 2082, begin: vi.fn(), add: vi.fn(), retire: vi.fn(),
    finish: vi.fn(() => { canvas.width = 2496; canvas.height = 1728; }),
    snapshot: (out: CanvasRenderingContext2D) => out.drawImage(canvas, 671, 178),
  };
  const acquire = vi.spyOn(FilteredTiles, 'acquire').mockReturnValue(tiles as any);
  change(); f.draw();
  change(); f.draw();
  expect(acquire).toHaveBeenCalledOnce();
  expect(tiles.finish).toHaveBeenLastCalledWith(true);
  expect(tiles.retire).not.toHaveBeenCalled();
  const out = { save: vi.fn(), restore: vi.fn(), drawImage: vi.fn() };
  f.pass.snapshot(out as any);
  expect(out.drawImage.mock.calls[0]).toEqual([canvas, 671, 178]);
  expect(out.drawImage.mock.calls[1][0]).toBe(f.sky);
  vi.stubGlobal('devicePixelRatio', 1.25);
  change(); f.draw();
  expect(tiles.finish).toHaveBeenLastCalledWith(false);
  f.background.width = 1920;
  f.background.height = 1002;
  change(); f.draw();
  expect(tiles.retire).toHaveBeenCalledOnce();
  f.pass.destroy();
});

function stripFixture() {
  const f = fixture(), canvas = document.createElement('canvas');
  filtered.mockReturnValue(true);
  vi.stubGlobal('WebGL2RenderingContext', class {});
  vi.stubGlobal('devicePixelRatio', 1);
  vi.spyOn(navigator, 'hardwareConcurrency', 'get').mockReturnValue(8);
  f.background.width = f.sky.width = 3840;
  f.background.height = f.sky.height = 2082;
  f.background.style.visibility = 'visible';
  const clear = vi.fn(), camera = { x: 1000.1, y: 800.2, scale: .025 };
  Object.assign(f.below, { _clear: clear, context: { ...f.ctx, getTransform: () => ({ isIdentity: true }) } });
  Object.assign(f.below.viewport, { pixelFromPoint: (p: object) => p });
  const item = {
    opacity: 1, source: { width: 66000, height: 580, __pixelScenes: true, __drawViewport() {} },
    imageToViewportCoordinates: (x: number, y: number) => ({
      x: x * camera.scale + camera.x, y: y * camera.scale + camera.y,
    }),
  };
  const change = f.viewer.addHandler.mock.calls.find(([event]) => event === 'viewport-change')![1];
  vi.spyOn(FilteredTiles, 'acquire').mockReturnValue({
    canvas, width: 3840, height: 2082, begin() {}, add() {}, finish() {}, retire() {}, snapshot() {},
  } as any);
  const render = vi.fn(function(this: any, items: any[]) {
    if (this._renderingTarget === canvas) return f.render.call(this, items);
    this._clear();
  });
  const layers = [...f.items.slice(0, 3), item];
  const move = () => { change(); f.pass.draw(layers, render); };
  return { ...f, item, camera, move, clear, rest: () => f.pass.draw(layers, render) };
}

it('copies a sparse lower scene at integer coordinates and clears its previous footprint before moving', () => {
  const f = stripFixture();
  f.move();
  const panel = f.background.previousElementSibling as HTMLCanvasElement;
  expect(panel.tagName).toBe('CANVAS');
  expect([panel.width, panel.height, panel.style.transform]).toEqual([1664, 64, 'translate(993px,775px)']);
  expect(f.pass.combined).toBe(false); // Snapshots still use the original full-size background.
  expect(f.background.style.visibility).toBe('hidden');
  expect(f.clear).toHaveBeenCalledWith(undefined, undefined);
  expect(f.ctx.drawImage).toHaveBeenCalledWith(f.background, 993, 775, 1664, 64, 0, 0, 1664, 64);
  f.camera.y += 150;
  f.move();
  expect(f.clear).toHaveBeenLastCalledWith(undefined, { x: 993, y: 775, width: 1664, height: 64 });
  expect(panel.style.transform).toBe('translate(993px,925px)');
  f.rest();
  expect(panel.isConnected).toBe(false);
  expect(f.background.style.visibility).toBe('visible');
  f.move();
  expect(f.clear).toHaveBeenLastCalledWith(undefined, undefined);
  f.pass.destroy();
  expect(panel.isConnected).toBe(false);
  expect(panel.width).toBe(0);
  expect(f.background.style.visibility).toBe('visible');
});

it('restores the native lower surface on context loss, copy failure, dense coverage and unsupported projections', () => {
  const f = stripFixture();
  f.move();
  const panel = f.background.previousElementSibling!;
  for (const source of [panel, f.background]) {
    source.dispatchEvent(new Event('contextlost'));
    expect(panel.isConnected).toBe(false);
    expect(f.background.style.visibility).toBe('visible');
    f.move();
    expect(f.clear).toHaveBeenLastCalledWith(undefined, undefined);
  }
  f.ctx.drawImage.mockImplementationOnce(() => { throw Error('copy failed'); });
  f.move();
  expect(panel.isConnected).toBe(false);
  expect(f.background.style.visibility).toBe('visible');
  f.item.source.height = 25000;
  f.move();
  expect(panel.isConnected).toBe(false);
  f.item.source.height = 580;
  f.move();
  expect(panel.isConnected).toBe(true);
  vi.stubGlobal('devicePixelRatio', 1.25);
  f.move();
  expect(panel.isConnected).toBe(false);
  vi.stubGlobal('devicePixelRatio', 1);
  f.move();
  Object.assign(f.item, { getClip: () => ({}) });
  f.move();
  expect(panel.isConnected).toBe(false);
  expect(f.background.style.visibility).toBe('visible');
  f.pass.destroy();
});

it('resolves fractional nearest samples even when a selected row and column intersect', () => {
  const image = createCanvas(516, 516), ink = image.getContext('2d');
  ink.fillStyle = 'red'; ink.fillRect(0, 0, 516, 516);
  ink.fillStyle = 'blue';
  for (let i = 0; i < 516; i += 2) ink.fillRect(i, 0, 1, 516);
  const a = createCanvas(780, 620), b = createCanvas(780, 620), native = a.getContext('2d'), moving = b.getContext('2d');
  native.imageSmoothingEnabled = moving.imageSmoothingEnabled = false;
  const tiles = new NearestTiles(780, 620);
  for (const [x, y, extent] of [[128.5, 20.25, 310.127], [-18.375, -3.125, 268.15], [0, 0, 516]]) {
    tiles.reset();
    native.clearRect(0, 0, 780, 620); moving.clearRect(0, 0, 780, 620);
    native.save(); native.translate(x + extent / 2, 0);
    native.drawImage(image, 0, 0, 516, 516, -extent / 2, y, extent, extent); native.restore();
    moving.save(); tiles.paint(moving as any, image as any, x, y, extent, extent); moving.restore();
    const left = Math.max(0, Math.ceil(x + 2)), top = Math.max(0, Math.ceil(y + 2));
    const width = Math.floor(x + extent - left - 2), height = Math.floor(y + extent - top - 2);
    expect(Buffer.compare(Buffer.from(native.getImageData(left, top, width, height).data),
      Buffer.from(moving.getImageData(left, top, width, height).data))).toBe(0);
  }
});

it('presents the biome and sky in the same 4K canvas without affecting the normal or resized view', () => {
  const f = fixture();
  f.background.width = f.sky.width = 3840;
  f.background.height = f.sky.height = 2082;
  f.background.style.visibility = 'visible';
  Object.assign(f.below, { blendSketch: vi.fn() });
  f.cost(60);
  f.draw(); f.draw(); f.draw();
  expect(f.pass.combined).toBe(true);
  expect(f.sky.parentElement).toBeNull();
  expect((f.below as any).blendSketch).toHaveBeenCalledOnce();
  expect(f.background.style.visibility).toBe('hidden');
  expect(f.ctx.drawImage).toHaveBeenLastCalledWith(f.background, 0, 0);
  const output = { drawImage: vi.fn() };
  f.pass.snapshot(output as any);
  expect(output.drawImage).toHaveBeenCalledOnce();
  expect(output.drawImage).toHaveBeenCalledWith(f.background.previousElementSibling!.firstElementChild, 0, 0);
  f.capture.getFullyLoaded = () => false;
  f.draw();
  expect(f.pass.combined).toBe(false);
  expect(f.background.style.visibility).toBe('visible');
  f.capture.getFullyLoaded = () => true;
  f.draw();
  expect(f.pass.combined).toBe(true);
  f.background.width = 1920; f.background.height = 1002;
  f.draw(); f.draw(); f.draw();
  expect(f.pass.combined).toBe(false);
  expect(f.background.style.visibility).toBe('visible');
  f.pass.clear();
  expect(f.background.previousElementSibling).toBeNull();
});

it('uses the first changed camera before OSD sets its animation flag and consumes the event once', () => {
  const f = fixture();
  f.viewer.isAnimating = () => false;
  const [event, start] = f.viewer.addHandler.mock.calls[0];
  expect(event).toBe('animation-start');
  const getZoom = f.below.viewport.getZoom;
  f.below.viewport.getZoom = () => getZoom(true);
  // Static openings and opacity-only animation must leave the stationary
  // camera ready for snapshots, even after repeated expensive paints.
  f.draw(); f.draw();
  start(); f.draw();
  expect(f.pass.visible).toBe(false);
  f.below.viewport.getZoom = getZoom;
  f.draw();
  expect(f.pass.visible).toBe(false);
  start(); f.draw();
  expect(f.pass.visible).toBe(true);
  f.draw();
  expect(f.pass.visible).toBe(false);
  f.below.viewport.getZoom = () => getZoom(true);
  f.below.viewport.getCenter = (current?: boolean) => ({ x: current ? 1 : 2, y: 0 });
  start(); f.draw();
  expect(f.pass.visible).toBe(true);
  f.pass.destroy();
  expect(f.pass.visible).toBe(false);
  expect(f.viewer.removeHandler).toHaveBeenCalledWith('animation-start', start);
});
