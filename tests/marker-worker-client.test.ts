import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('../src/telescope/marker-index-worker?worker', () => ({ default: class {
  terminate = vi.fn();
  constructor() { create(this); }
} }));
import { takeMarkerWorker, releaseMarkerWorker, discardMarkerWorker, warmMarkerWorker } from '../src/telescope/marker-worker-client';

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('navigator', { deviceMemory: 8, maxTouchPoints: 0, hardwareConcurrency: 8 });
  create.mockClear();
});
afterEach(() => {
  discardMarkerWorker();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('lends a warm slot exclusively and retains at most one atlas between completed projections', () => {
  warmMarkerWorker(); warmMarkerWorker();
  expect(create).toHaveBeenCalledOnce();
  const a = takeMarkerWorker(), b = takeMarkerWorker();
  expect(a.worker).not.toBe(b.worker);
  a.atlas = { item: { x: 0, y: 0, w: 12, h: 10 } };
  releaseMarkerWorker(a); releaseMarkerWorker(b);
  expect(b.worker.terminate).toHaveBeenCalledOnce();
  const next = takeMarkerWorker();
  expect(next).toBe(a);
  expect(next.atlas).toBe(a.atlas);
  vi.advanceTimersByTime(17000);
  expect(a.worker.terminate).not.toHaveBeenCalled();
  releaseMarkerWorker(next);
  vi.advanceTimersByTime(17000);
  expect(a.worker.terminate).toHaveBeenCalledOnce();
});

it('drops an idle bootstrap failure and rejects returns after the viewer retires', () => {
  warmMarkerWorker();
  const idle = create.mock.calls[0][0];
  idle.onerror({});
  expect(idle.terminate).toHaveBeenCalledOnce();
  const busy = takeMarkerWorker();
  expect(busy.worker).not.toBe(idle);
  discardMarkerWorker();
  releaseMarkerWorker(busy);
  expect(busy.worker.terminate).toHaveBeenCalledOnce();
});

it.each([{maxTouchPoints: 5}, {deviceMemory: 2}, {hardwareConcurrency: 2}])(
  'leaves constrained devices on a single-use projection worker', device => {
    vi.stubGlobal('navigator', { ...navigator, ...device });
    warmMarkerWorker();
    expect(create).not.toHaveBeenCalled();
    const lease = takeMarkerWorker();
    releaseMarkerWorker(lease);
    expect(lease.worker.terminate).toHaveBeenCalledOnce();
  });
