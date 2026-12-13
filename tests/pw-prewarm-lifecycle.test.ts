// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ workers: [] as any[] }));
vi.mock('../src/data-archive', () => ({ getDataZip: vi.fn() }));
vi.mock('../src/renderer_settings', () => ({ useRenderPerfGeneration: () => true }));
vi.mock('../src/telescope/load-telescope', () => ({ loadTelescopeModules: vi.fn() }));
vi.mock('../src/telescope/telescope-dom-shim', () => ({ installTelescopeShim: vi.fn() }));
vi.mock('../src/telescope/telescope-data-bridge', () => ({ installFetchInterceptor: vi.fn(), installImageSrcInterceptor: vi.fn() }));
vi.mock('../src/telescope/telescope-cache-version', () => ({ ensureTelescopeCacheVersion: vi.fn() }));
vi.mock('../src/telescope/prepared-scene-pixels', () => ({ restorePreparedScenePixels: vi.fn() }));
vi.mock('../src/telescope/pw-worker?worker', () => ({ default: class {
  onmessage: any = null;
  onerror: any = null;
  messages: any[] = [];
  terminate = vi.fn();
  constructor() { state.workers.push(this); }
  postMessage(data: any) { this.messages.push(data); }
} }));
import { getDataZip } from '../src/data-archive';
import { prewarmParallelWorlds, releaseParallelWorlds, warmGenerationWorker } from '../src/telescope/telescope-adapter';

function archiveBarrier() {
  let resolve!: (value: any) => void;
  const promise = new Promise<any>(done => { resolve = done; });
  vi.mocked(getDataZip).mockReturnValue(promise);
  return { resolve };
}

describe('side-world prewarm archive/lifecycle ordering', () => {
  beforeEach(() => {
    releaseParallelWorlds();
    vi.clearAllMocks();
    state.workers.length = 0;
    vi.stubGlobal('Worker', class {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(async () => {
    releaseParallelWorlds();
    await Promise.resolve();
    await Promise.resolve();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('prepares one seed-independent worker that foreground generation reuses', async () => {
    const warm = warmGenerationWorker(new AbortController().signal);
    expect(getDataZip).not.toHaveBeenCalled();
    expect(state.workers).toHaveLength(1);
    const worker = state.workers[0], job = worker.messages[0];
    expect(job).toMatchObject({ prepareOnly: true, warmLayout: true });
    expect(job).not.toHaveProperty('seed');
    const done = (worker: any) => worker.onmessage({ data: { ...worker.messages.at(-1), success: true, pois: [], pixelScenes: [] } });
    done(worker);
    await warm;
    const archive = archiveBarrier();
    prewarmParallelWorlds();
    archive.resolve({});
    await vi.waitFor(() => expect(worker.messages).toHaveLength(2));
    expect(state.workers).toHaveLength(2);
    expect(worker.terminate).not.toHaveBeenCalled();
    state.workers.forEach(done);
  });

  it('immediately terminates an interrupted Daily warmup and can retry on a new worker', async () => {
    const controller = new AbortController();
    const pending = warmGenerationWorker(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(state.workers[0].terminate).toHaveBeenCalledOnce();
    expect(state.workers[0].onmessage).toBeNull();
    await expect(warmGenerationWorker(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(state.workers).toHaveLength(1);
    const retry = warmGenerationWorker(new AbortController().signal);
    const worker = state.workers[1];
    worker.onmessage({ data: { ...worker.messages[0], success: true, pois: [], pixelScenes: [] } });
    await retry;
  });

  it('warms each worker once while the artwork catalog is still unavailable', async () => {
    const archive = archiveBarrier();
    prewarmParallelWorlds();
    prewarmParallelWorlds();
    expect(state.workers).toHaveLength(2);
    expect(getDataZip).not.toHaveBeenCalled();
    archive.resolve({});
    await Promise.resolve();
    expect(state.workers).toHaveLength(2);
    expect(state.workers.every(worker => worker.messages.length === 1 && worker.messages[0].prepareOnly)).toBe(true);
    for (const worker of state.workers) {
      const job = worker.messages[0];
      worker.onmessage({ data: { requestId: job.requestId, pw: 0, success: true, pois: [], pixelScenes: [] } });
    }
  });

  it('cannot revive workers after leaving the map during archive loading', async () => {
    const archive = archiveBarrier();
    prewarmParallelWorlds();
    releaseParallelWorlds();
    archive.resolve({});
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(state.workers).toHaveLength(2);
    for (const worker of state.workers) {
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(worker.onmessage).toBeNull();
    }
    expect(String(vi.mocked(console.warn).mock.calls[0][1])).toContain('disposed');
  });

  it('does not create workers for a single world and recovers from a failed input download', async () => {
    prewarmParallelWorlds([0]);
    expect(getDataZip).not.toHaveBeenCalled();
    expect(state.workers).toHaveLength(0);
    prewarmParallelWorlds();
    const [first, second] = state.workers;
    first.onmessage({ data: { ...first.messages[0], success: false, error: 'template unavailable' } });
    second.onmessage({ data: { ...second.messages[0], success: true, pois: [], pixelScenes: [] } });
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(String(vi.mocked(console.warn).mock.calls[0][1])).toContain('template unavailable');
    prewarmParallelWorlds();
    expect(state.workers).toHaveLength(3);
    for (const worker of state.workers.slice(1))
      worker.onmessage({ data: { ...worker.messages.at(-1), success: true, pois: [], pixelScenes: [] } });
  });
});
