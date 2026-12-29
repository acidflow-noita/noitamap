// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginPOIFlight, drawBakedFlight, flightCamera, flightLanding, flyingToPOI, installSearchWarmup } from '../src/poi-flight';

const gpu = vi.hoisted(() => ({ draw: vi.fn(), remove: vi.fn(), warm: vi.fn() }));
const createSurface = vi.hoisted(() => vi.fn(() => gpu));
vi.mock('../src/telescope/navigation-sprite-shaders', () => ({ filtersReducedImages: () => true }));
vi.mock('../src/telescope/flight-tiles', () => ({ createFlightSurface: createSurface }));

const destination = { x: 6915, y: 8493, zoom: .001 };

function fixture() {
  const handlers = new Map<string, Set<() => void>>();
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const viewport = { getRotation: () => 0, getFlip: () => false };
  const items = [
    { source: { __staticBackground: true }, opacity: 1, _currentMaxTilesPerFrame: 16 },
    { source: { __bakedDzi: true }, opacity: 1, _currentMaxTilesPerFrame: 9 },
    { source: { __drawViewport: vi.fn() }, opacity: 1, _currentMaxTilesPerFrame: 16 },
  ];
  const release = vi.fn();
  const viewer = {
    viewport, drawer: { viewport, canvas, getType: () => 'canvas' },
    world: { getItemCount: () => items.length, getItemAt: (i: number) => items[i] },
    forceRedraw: vi.fn(),
    staticBackgroundResidency: { prepareFlight: vi.fn(() => release) },
    addHandler(name: string, fn: () => void) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name)!.add(fn);
    },
    addOnceHandler(name: string, fn: () => void) { this.addHandler(name, fn); },
    removeHandler(name: string, fn: () => void) { handlers.get(name)?.delete(fn); },
    fire(name: string) { for (const fn of handlers.get(name) ?? []) fn(); },
  };
  const draw = () => drawBakedFlight(viewer.drawer, items, vi.fn());
  return { viewer, items, viewport, release, draw };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('WebGL2RenderingContext', class {});
  vi.stubGlobal('navigator', { hardwareConcurrency: 8, maxTouchPoints: 0 });
  gpu.draw.mockReturnValue(true);
});
afterEach(() => {
  vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
  document.body.replaceChildren();
});

it('prioritizes the submitted target and releases only the active camera budget', () => {
  const { viewer, items, viewport, draw, release } = fixture();
  const prefetch = vi.fn(async (..._args: any[]) => {});
  Object.assign(items[2].source, { __worldEdgeDetail: { prefetch } });
  Object.assign(viewport, { getContainerSize: () => ({ x: 1500, y: 750 }) });
  const flight = beginPOIFlight(viewer, destination);
  expect(prefetch).toHaveBeenCalledTimes(1);
  const [area, , , wanted] = prefetch.mock.calls[0];
  expect(area).toEqual({ left: 6159, right: 7671, top: 7987, bottom: 8999 });
  expect(wanted()).toBe(true);
  expect(viewer.staticBackgroundResidency.prepareFlight).toHaveBeenCalledWith(destination);
  expect(items.map(i => i._currentMaxTilesPerFrame)).toEqual([1,1,16]);
  expect(flyingToPOI(viewport)).toBe(true);
  const ahead = { ...destination, x: -100 };
  flight.lookAhead(ahead);
  expect(flightCamera(viewport)).toBe(ahead);
  expect(flightLanding(viewport)).toBeUndefined();
  flight.lookAhead(ahead, true);
  expect(flightLanding(viewport)).toBe(destination);
  expect(draw()).toBe(true);
  flight.end(); flight.end();
  expect(flightLanding(viewport)).toBeUndefined();
  expect(wanted()).toBe(false);
  expect(release).toHaveBeenCalledOnce();
  expect(flightCamera(viewport)).toBeUndefined();
  expect(items.map(i => i._currentMaxTilesPerFrame)).toEqual([16,9,16]);
  expect(draw()).toBe(false);
  expect(gpu.remove).not.toHaveBeenCalled();
  viewer.fire('update-viewport'); viewer.fire('close');
  expect(gpu.remove).toHaveBeenCalledOnce();
});

it('drops an unsupported or failed layer immediately and leaves Canvas in charge', () => {
  const { viewer, items, draw } = fixture();
  const flight = beginPOIFlight(viewer, destination);
  items.reverse();
  expect(draw()).toBe(false);
  items.reverse();
  gpu.draw.mockReturnValueOnce(false);
  expect(draw()).toBe(false);
  expect(draw()).toBe(false);
  expect(gpu.draw).toHaveBeenCalledOnce();
  expect(gpu.remove).toHaveBeenCalledOnce();
  flight.end();
});

it('warms only already displayed tiles on search and cancels expiry after selection', () => {
  const { viewer, items, draw } = fixture();
  const idle = vi.fn();
  vi.stubGlobal('requestIdleCallback', idle);
  vi.stubGlobal('cancelIdleCallback', vi.fn());
  Object.assign(items[1], { lastDrawn: [{ tile: 'current' }] });
  installSearchWarmup(viewer);
  const input = document.createElement('input'); document.body.append(input);
  input.focus();
  expect(idle).not.toHaveBeenCalled();
  input.id = 'unified-search-input';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  idle.mock.calls[0][0]({ timeRemaining: () => 4 });
  expect(gpu.warm.mock.calls[0][0]).toEqual(['current']);
  const flight = beginPOIFlight(viewer, destination);
  expect(draw()).toBe(true);
  expect(createSurface).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(5200);
  expect(gpu.remove).not.toHaveBeenCalled();
  flight.end();
  viewer.fire('before-destroy');
  expect(gpu.remove).toHaveBeenCalledOnce();
});

it('never allocates a desktop tile surface on a touch device', () => {
  vi.stubGlobal('navigator', { maxTouchPoints: 5, hardwareConcurrency: 8 });
  const { viewer, draw } = fixture();
  const flight = beginPOIFlight(viewer, destination);
  expect(draw()).toBe(false);
  expect(createSurface).not.toHaveBeenCalled();
  flight.end();
});
