// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { scheduleMapAssetWarmup } from '../src/telescope/daily-asset-prewarm';
import { prepareDailyAssetsOffThread } from '../src/telescope/daily-asset-worker-client';
import { backgroundAssetYield, prepareAssetJobs } from '../src/telescope/background-idle';

vi.mock('../src/telescope/daily-asset-worker-client', () => ({ prepareDailyAssetsOffThread: vi.fn() }));
vi.mock('../src/renderer_settings', () => ({ useRenderPerfGeneration: () => true }));

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(dispose => dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function setup(options: { saveData?: boolean; busy?: boolean; noLocks?: boolean; blocked?: boolean;
  dynamic?: Parameters<typeof scheduleMapAssetWarmup>[2] } = {}) {
  vi.useFakeTimers();
  const visible = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
  vi.stubGlobal('Worker', class {});
  vi.stubGlobal('caches', {});
  if (options.blocked) Object.defineProperty(globalThis, 'caches', {
    configurable: true, get() { throw new DOMException('Denied', 'SecurityError'); },
  });
  vi.stubGlobal('BroadcastChannel', undefined);
  const connection = Object.assign(new EventTarget(), { saveData: Boolean(options.saveData) });
  const request = vi.fn(async (_name, _options, callback) => callback());
  vi.stubGlobal('navigator', { locks: options.noLocks ? undefined : { request }, connection, onLine: true });
  vi.mocked(prepareDailyAssetsOffThread).mockImplementation((_request, signal) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
  const map = new EventTarget();
  const loader = { jobsInProgress: 0 };
  const generationBusy = vi.fn(() => Boolean(options.busy));
  const bakedItem = { source: { __bakedDzi: true }, getDrawArea: () => ({}), getFullyLoaded: vi.fn(() => true) };
  const handle = scheduleMapAssetWarmup({
    addHandler: map.addEventListener.bind(map), removeHandler: map.removeEventListener.bind(map), imageLoader: loader,
    world: { getItemCount: () => 1, getItemAt: () => bakedItem },
  }, generationBusy, options.dynamic);
  cleanups.push(handle.dispose);
  return { map, loader, connection, request, visible, generationBusy, handle, bakedItem };
}
const idle = () => vi.advanceTimersByTimeAsync(1600);

it('continues the foreground map when reading the CacheStorage property throws', async () => {
  const dynamic = { dailyView: () => 'live' as const, warm: vi.fn(async () => {}) };
  const { handle, request } = setup({ blocked: true, dynamic });
  handle.changed();
  await idle();
  expect(dynamic.warm).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();
  expect(prepareDailyAssetsOffThread).not.toHaveBeenCalled();
});

it('warms the generator once after visible Daily tiles finish even without download locks', async () => {
  const dynamic = { dailyView: vi.fn((): 'baked' | undefined => undefined), warm: vi.fn(async () => {}) };
  const { handle, bakedItem } = setup({ noLocks: true, dynamic });
  await idle();
  expect(dynamic.warm).not.toHaveBeenCalled();
  dynamic.dailyView.mockReturnValue('baked');
  bakedItem.getFullyLoaded.mockReturnValue(false);
  handle.changed(); await idle();
  expect(dynamic.warm).not.toHaveBeenCalled();
  bakedItem.getFullyLoaded.mockReturnValue(true);
  await idle(); handle.changed(); await idle();
  expect(dynamic.warm).toHaveBeenCalledOnce();
  expect(prepareDailyAssetsOffThread).not.toHaveBeenCalled();
});

it('stops a Daily warmup on input and gives a foreground seed priority', async () => {
  const dynamic = { dailyView: () => 'baked' as const, warm: vi.fn((signal: AbortSignal) => new Promise<void>(resolve =>
    signal.addEventListener('abort', () => resolve(), { once: true }))) };
  const { map, handle, generationBusy } = setup({ dynamic });
  await idle(); map.dispatchEvent(new Event('zoom'));
  expect(dynamic.warm.mock.calls[0][0].aborted).toBe(true);
  generationBusy.mockReturnValue(true);
  handle.changed(); await idle();
  expect(dynamic.warm).toHaveBeenCalledTimes(1);
  generationBusy.mockReturnValue(false); handle.changed(); await idle();
  expect(dynamic.warm).toHaveBeenCalledTimes(2);
});

it('warms a completed live Daily without requiring a baked tile source', async () => {
  const dynamic = { dailyView: () => 'live' as const, warm: vi.fn(async () => {}) };
  const { bakedItem } = setup({ dynamic });
  bakedItem.source.__bakedDzi = false;
  await idle();
  expect(dynamic.warm).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal), 'live');
});

it('yields to toolbar input while the map is stationary and resumes after quiet', async () => {
  const warm = vi.fn((signal: AbortSignal) => new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true })));
  setup({ dynamic: { dailyView: () => 'baked', warm } });
  await idle();
  const key = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
  expect(document.body.dispatchEvent(key)).toBe(true);
  expect(warm.mock.calls[0][0].aborted).toBe(true);
  await idle();
  expect(warm).toHaveBeenCalledTimes(2);
});

it('waits for foreground work and takes one shared download lock on an idle map', async () => {
  const { request, loader, generationBusy, handle } = setup({ busy: true });
  await idle();
  expect(request).not.toHaveBeenCalled();
  generationBusy.mockReturnValue(false);
  loader.jobsInProgress = 1;
  handle.changed();
  await idle();
  expect(request).not.toHaveBeenCalled();
  loader.jobsInProgress = 0;
  await idle();
  expect(request.mock.calls[0][0]).toBe('noitamap-source-download');
  expect(prepareDailyAssetsOffThread).toHaveBeenCalledOnce();
});

it('stops during map motion and after the tab closes, then resumes when visible and idle', async () => {
  const { map, visible } = setup();
  const signal = () => vi.mocked(prepareDailyAssetsOffThread).mock.lastCall![1];
  await idle();
  map.dispatchEvent(new Event('canvas-press'));
  expect(signal().aborted).toBe(true);
  await idle();
  expect(prepareDailyAssetsOffThread).toHaveBeenCalledTimes(1);
  map.dispatchEvent(new Event('canvas-release'));
  await idle();
  expect(signal().aborted).toBe(false);
  visible.mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(signal().aborted).toBe(true);
  await idle();
  expect(prepareDailyAssetsOffThread).toHaveBeenCalledTimes(2);
  visible.mockReturnValue(false);
  document.dispatchEvent(new Event('visibilitychange'));
  await idle();
  window.dispatchEvent(new Event('pagehide'));
  expect(signal().aborted).toBe(true);
  await idle();
  expect(prepareDailyAssetsOffThread).toHaveBeenCalledTimes(3);
});

it('respects data saver and stops scheduling after the worker confirms all files are present', async () => {
  const { connection, handle } = setup({ saveData: true });
  await idle();
  expect(prepareDailyAssetsOffThread).not.toHaveBeenCalled();
  connection.saveData = false;
  vi.mocked(prepareDailyAssetsOffThread).mockResolvedValue({ type: 'done', prepared: 0, failures: 0, elapsedMs: 1 });
  connection.dispatchEvent(new Event('change'));
  await idle(); handle.changed(); await idle();
  expect(prepareDailyAssetsOffThread).toHaveBeenCalledTimes(1);
});

it("releases an idle wait immediately when foreground initialization takes over", async () => {
  const request = vi.fn(() => 42),
    cancel = vi.fn();
  vi.stubGlobal("requestIdleCallback", request);
  vi.stubGlobal("cancelIdleCallback", cancel);
  const promotion = new AbortController(),
    finished = vi.fn();
  const pending = backgroundAssetYield(promotion.signal).then(finished);
  expect(finished).not.toHaveBeenCalled();
  promotion.abort();
  await pending;
  expect(cancel).toHaveBeenCalledWith(42);
  expect(finished).toHaveBeenCalledOnce();
});

it("promotes the same background decode queue to eight foreground jobs without duplication", async () => {
  const idle = vi.fn(() => 7);
  vi.stubGlobal("requestIdleCallback", idle);
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  const promotion = new AbortController(),
    jobs = Array.from({ length: 12 }, (_, i) => i);
  const running = new Map<number, () => void>();
  let maxActive = 0;
  const load = vi.fn(
    (key: number) =>
      new Promise<void>((done) => {
        running.set(key, () => {
          running.delete(key);
          done();
        });
        maxActive = Math.max(maxActive, running.size);
      }),
  );
  const pending = prepareAssetJobs(jobs, load, promotion.signal);
  expect(idle).toHaveBeenCalledOnce();
  expect(load).not.toHaveBeenCalled();
  promotion.abort();
  await vi.waitFor(() => expect(running.size).toBe(8));
  for (const done of [...running.values()]) done();
  await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(12));
  for (const done of [...running.values()]) done();
  await pending;
  expect(maxActive).toBe(8);
  expect(load.mock.calls.map(([key]) => key).sort((a, b) => a - b)).toEqual(
    jobs,
  );
});

it("finishes an empty job list without an idle wait", async () => {
  const load = vi.fn(),
    idle = vi.fn();
  await prepareAssetJobs([], load, new AbortController().signal, idle);
  expect(load).not.toHaveBeenCalled();
  expect(idle).not.toHaveBeenCalled();
});
