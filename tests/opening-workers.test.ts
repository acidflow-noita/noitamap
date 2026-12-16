// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openingWorker, previousTerrain, warmOpeningWorkers } from '../src/opening-workers';
import { loadSceneAssetOffThread } from '../src/telescope/scene-input-loader';

const launched = vi.hoisted(() => ({ count: 0, fail: false }));
vi.mock('../src/telescope/prepared-scenes-worker?worker', () => ({ default: class { constructor() { return new Worker('scenes'); } } }));
vi.mock('../src/search/world-search-worker?worker', () => ({ default: class { constructor() { return new Worker('search'); } } }));
class FakeWorker {
  postMessage = vi.fn();
  terminate = vi.fn();
  onerror?: () => void;
  onmessage?: (ev: any) => void;
  constructor() {
    if (launched.fail) throw Error('Blocked');
    ++launched.count;
    workers.push(this);
  }
}
const workers: FakeWorker[] = [];
beforeEach(() => {
  workers.length = launched.count = 0;
  launched.fail = false;
  vi.useFakeTimers();
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('OffscreenCanvas', class {});
  vi.stubGlobal('navigator', { maxTouchPoints: 0, hardwareConcurrency: 8 });
  sessionStorage.setItem(previousTerrain, JSON.stringify(['world', 16384, 42]));
});
afterEach(() => {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

it('only warms a matching desktop seed and never posts work to an unclaimed thread', () => {
  warmOpeningWorkers(1);
  expect(workers).toHaveLength(0);
  warmOpeningWorkers(42);
  warmOpeningWorkers(42);
  expect(workers).toHaveLength(5);
  expect(workers.every(worker => !worker.postMessage.mock.calls.length)).toBe(true);
  const terrain = openingWorker('terrain');
  expect(workers).toHaveLength(5);
  expect(openingWorker('terrain')).not.toBe(terrain);
  vi.advanceTimersByTime(5000);
  expect(terrain.terminate).not.toHaveBeenCalled();
  expect(workers.filter(worker => worker.terminate.mock.calls.length)).toHaveLength(4);
  expect(openingWorker('images')).not.toBe(workers[1]);
});

it('keeps the ordinary construction path after a worker error, stale hint or touch reload', () => {
  vi.stubGlobal('navigator', { hardwareConcurrency: 12, maxTouchPoints: 1 });
  warmOpeningWorkers(42);
  vi.stubGlobal('navigator', { hardwareConcurrency: 12, maxTouchPoints: 0 });
  sessionStorage.setItem(previousTerrain, 'bad');
  warmOpeningWorkers(42);
  sessionStorage.setItem(previousTerrain, JSON.stringify(['world', 16384]));
  warmOpeningWorkers(42);
  expect(workers).toHaveLength(0);
  sessionStorage.setItem(previousTerrain, JSON.stringify(['world', 16384, 42]));
  launched.fail = true;
  warmOpeningWorkers(42);
  expect(workers).toHaveLength(0);
  launched.fail = false;
  warmOpeningWorkers(42);
  for (const worker of workers) worker.onerror?.();
  expect(workers.every(w => w.terminate.mock.calls.length === 1)).toBe(true);
  openingWorker('pixels');
  expect(workers).toHaveLength(6);
});

it('keeps progress separate from validated scene inputs and permits page fallback after a failure', async () => {
  const asset = { key: 'prepared-scenes/full', fullPixels: true, url: '/full.bin.gz', scenes: 1 };
  const progress = vi.fn();
  const load = () => loadSceneAssetOffThread(asset, 123, 'rev', () => openingWorker('scenes'), progress);
  const first = load();
  const worker = workers[0];
  expect(worker.postMessage).toHaveBeenCalledWith({ asset, bytes: 123, provenance: 'rev' });
  worker.onmessage!({ data: { progress: true } });
  expect(progress).toHaveBeenCalledOnce();
  worker.onmessage!({ data: { error: 'broken' } });
  expect(await first).toBeUndefined();
  expect(worker.terminate).toHaveBeenCalledOnce();
  const second = load();
  const scenes = { fullPixels: true, data: { one: {} } };
  workers[1].onmessage!({ data: { scenes } });
  expect(await second).toBe(scenes);
  // The successful worker owns its cache write until it closes itself.
  expect(workers[1].terminate).not.toHaveBeenCalled();
});
