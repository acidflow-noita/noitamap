import { describe, expect, it, vi } from 'vitest';
import { ParallelWorldWorkerPool, worldScanLimit } from '../src/telescope/pw-worker-pool';

function harness(limit = 2) {
  const workers: any[] = [];
  const factory = () => {
    const worker: any = { onmessage: null, onerror: null, terminate: vi.fn(), messages: [],
      postMessage(data: any) { worker.messages.push(data); },
      done(success = true) {
        const input = worker.messages.at(-1);
        const result = input.kind === 'layout' ? { layers: [], spawns: [] } : { pois: [], pixelScenes: [] };
        worker.onmessage({ data: { success, requestId: input.requestId, pw: input.pw, ...result, error: 'bad seed', phase: 'scanning' } });
      } };
    workers.push(worker); return worker;
  };
  const pool = new ParallelWorldWorkerPool(factory, limit);
  const scenes = vi.fn(() => ({ version: 1 as const, fullPixels: false, data: { a: {} }, spawns: { a: [] } }));
  return { pool, workers, scenes };
}

describe('persistent parallel-world worker pool', () => {
  it('prepares both workers once without posting raw scene snapshots', async () => {
    const { pool, workers, scenes } = harness();
    const prepared = pool.prewarm(true);
    expect(pool.prewarm(true)).toBe(prepared);
    expect(workers).toHaveLength(2);
    expect(workers.every(worker => worker.messages[0].prepareOnly && !worker.messages[0].workerScenes)).toBe(true);
    const queued = pool.run({ pw: -1, seed: 42, fullPixels: true }, scenes);
    expect(pool.stats.queued).toBe(1);
    workers[0].done(); workers[1].done(); await prepared;
    expect(workers[0].messages[1].workerScenes).toBeUndefined();
    workers[0].done(); await queued;
    await pool.prewarm(true);
    expect(scenes).not.toHaveBeenCalled();
    expect(pool.stats).toMatchObject({ workers: 2, sceneSnapshots: 0, completed: 1 });
    pool.dispose();
  });
  it('bounds parallelism and sends each scene snapshot once across queued seeds', async () => {
    const { pool, workers, scenes } = harness();
    const pending = [-1, 1, -1, 1].map((pw, seed) => pool.run({ pw, seed, fullPixels: false }, scenes));
    expect(workers).toHaveLength(2); expect(pool.stats.queued).toBe(2);
    expect(workers.every(worker => worker.messages.length === 1)).toBe(true);
    workers[0].done(); workers[1].done();
    expect(workers.every(worker => worker.messages.length === 2)).toBe(true);
    expect(workers.every(worker => worker.messages[0].workerScenes && worker.messages[1].workerScenes === undefined)).toBe(true);
    workers[0].done(); workers[1].done(); await Promise.all(pending);
    expect(scenes).toHaveBeenCalledTimes(2);
    expect(pool.stats).toMatchObject({ workers: 2, busy: 0, queued: 0, sceneSnapshots: 2, completed: 4 });
    pool.dispose();
  });
  it('retires failed workers and gives replacements a complete scene snapshot', async () => {
    const { pool, workers, scenes } = harness();
    const first = pool.run({ pw: -1, fullPixels: false }, scenes);
    workers[0].done(false);
    await expect(first).rejects.toThrow('PW -1, scanning: bad seed');
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    const next = pool.run({ pw: -1, fullPixels: false }, scenes);
    expect(workers[1].messages[0].workerScenes).toBeDefined();
    workers[1].done(); await next; pool.dispose();
  });
  it('replaces idle fork resources and rejects mismatched responses', async () => {
    const { pool, workers, scenes } = harness();
    const first = pool.run({ pw: 1, fullPixels: false }, scenes); workers[0].done(); await first;
    const next = pool.run({ pw: 1, fullPixels: true }, scenes);
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(pool.stats.workers).toBe(1);
    workers[1].onmessage({ data: { requestId: -1, pw: 1, success: true } });
    await expect(next).rejects.toThrow('Mismatched'); pool.dispose();
  });
  it('cancels a superseded seed without dispatching its queued worlds or cancelling the next seed', async () => {
    const { pool, workers, scenes } = harness();
    const old = new AbortController();
    const obsolete = Promise.allSettled([-1, 0, 1].map(pw =>
      pool.run({ pw, seed: 1, fullPixels: true }, scenes, old.signal)));
    const replacement = pool.runLayout({ pw: 0, seed: 2, fullPixels: true });
    old.abort();
    expect((await obsolete).map(job => job.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(workers.flatMap(worker => worker.messages.map((m: any) => m.seed))).toEqual([1, 1, 2]);
    const current = workers[2];
    current.onmessage({ data: { success: true, requestId: current.messages[0].requestId, pw: 0, layers: [], spawns: [] } });
    await expect(replacement).resolves.toMatchObject({ layers: [], spawns: [] });
    pool.dispose();
  });
  it('disposes active and queued jobs without orphan threads', async () => {
    const { pool, workers, scenes } = harness();
    const jobs = [0, 1, 2].map(pw => pool.run({ pw, fullPixels: false }, scenes));
    pool.dispose();
    for (const job of jobs) await expect(job).rejects.toThrow('disposed');
    expect(workers.every(worker => worker.terminate.mock.calls.length === 1)).toBe(true);
    expect(pool.stats.workers).toBe(0); expect(pool.stats.queued).toBe(0);
    await expect(pool.run({ pw: 1, fullPixels: false }, scenes)).rejects.toThrow('disposed');
  });
});

it('starts three independent worlds together only with enough capacity', async () => {
  expect(worldScanLimit(undefined)).toBe(2);
  expect(worldScanLimit({ hardwareConcurrency: 4, deviceMemory: 8 })).toBe(2);
  expect(worldScanLimit({ hardwareConcurrency: 8, deviceMemory: 4 })).toBe(2);
  expect(worldScanLimit({ hardwareConcurrency: 8, maxTouchPoints: 5 })).toBe(2);
  const limit = worldScanLimit({ hardwareConcurrency: 8, deviceMemory: 8 });
  expect(limit).toBe(3);
  const { pool, workers } = harness(limit);
  const work = [0, -1, 1].map(pw => pool.run({ pw, fullPixels: true }));
  expect(workers.map(w => w.messages[0].pw)).toEqual([0, -1, 1]);
  for (const worker of workers.reverse()) worker.done();
  expect((await Promise.all(work)).map(r => r.pw)).toEqual([0, -1, 1]);
  pool.dispose();
});


describe('Wang template ownership', () => {
  it('waits for the one preloading worker when other scene workers finish first', async () => {
    const { pool, workers } = harness(3);
    const warm = pool.prewarm(true);
    expect(workers.map(w => !!w.messages[0].eagerLayout)).toEqual([true, false, false]);
    const layout = pool.runLayout({ pw: 0, fullPixels: true, seed: 33 });
    workers[2].done(); workers[1].done();
    expect(pool.stats.queued).toBe(1);
    workers[0].done();
    expect(workers[0].messages[1]).toMatchObject({ kind: 'layout', seed: 33 });
    workers[0].done();
    await Promise.all([layout, warm]);
    await pool.prewarm(true);
    expect(workers.map(w => w.messages.length)).toEqual([2, 1, 1]);
    pool.dispose();
  });

  it('reuses completed Daily warmup and keeps approximate preparation unchanged', async () => {
    const { pool, workers } = harness();
    const idle = pool.run({ pw: 0, fullPixels: true, prepareOnly: true, warmLayout: true });
    workers[0].done(); await idle;
    const warm = pool.prewarm(true);
    workers[1].done(); workers[0].done(); await warm;
    const layout = pool.runLayout({ pw: 0, fullPixels: true, seed: 42 });
    expect(workers[0].messages.at(-1).kind).toBe('layout');
    workers[0].done(); await layout;
    const approximate = pool.prewarm(false);
    workers[2].done(); workers[3].done(); await approximate;
    expect(workers.flatMap(w => w.messages).some(job => job.eagerLayout)).toBe(false);
    pool.dispose();
  });

  it('moves queued layout to a surviving worker on failure, and replaces a cancelled owner', async () => {
    const { pool, workers } = harness();
    const warm = pool.prewarm(true);
    const signal = new AbortController();
    const pending = pool.runLayout({ pw: 0, fullPixels: true, seed: 91 }, signal.signal);
    workers[1].done(); workers[0].done(false);
    await expect(warm).rejects.toThrow('bad seed');
    expect(workers[1].messages[1].kind).toBe('layout');
    signal.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers[1].terminate).toHaveBeenCalledOnce();
    const next = pool.prewarm(true);
    expect(workers.slice(2).map(w => !!w.messages[0].eagerLayout)).toEqual([true, false]);
    workers[2].done(); workers[3].done(); await next;
    pool.dispose();
  });

  it('releases the queue immediately when a waiting layout is cancelled', async () => {
    const { pool, workers } = harness();
    const warm = pool.prewarm(true);
    workers[1].done();
    const controller = new AbortController();
    const layout = pool.runLayout({ pw: 0, fullPixels: true }, controller.signal);
    const next = pool.run({ pw: 1, fullPixels: true });
    controller.abort();
    await expect(layout).rejects.toMatchObject({ name: 'AbortError' });
    expect(workers[1].messages[1].pw).toBe(1);
    workers[1].done(); workers[0].done(); await Promise.all([warm, next]);
    pool.dispose();
  });
});

it('uses only a free initialized side worker for masks, leaving the layout worker available', async () => {
  const { pool, workers } = harness();
  const inputs = { masks: [], center: 35, owners: [] };
  const signal = new AbortController().signal;
  const bounds = { x: 0, y: 0, width: 512, height: 512 };
  expect(pool.tryClip(inputs, bounds, signal)).toBeUndefined();
  expect(workers).toHaveLength(0);
  const ready = pool.prewarm(true);
  workers[0].done(); workers[1].done();
  await ready;
  const clip = pool.tryClip(inputs, bounds, signal);
  const req = workers[1].messages[1];
  expect(req.kind).toBe('clip-data');
  expect(pool.tryClip(inputs, bounds, signal)).toBeUndefined();
  const layout = pool.runLayout({ pw: 0, fullPixels: true });
  expect(workers[0].messages[1].kind).toBe('layout');
  workers[0].done();
  const packed = { data: new Uint32Array([1, 0, 0, 0]), rows: 1, columns: 1, left: 0, top: 0 };
  workers[1].onmessage({ data: { success: true, pw: 0, requestId: req.requestId, packed } });
  expect((await clip)?.packed).toEqual(packed);
  await layout;
  expect(pool.stats.busy).toBe(0);
  pool.dispose();
});

describe('saving on the side scanner', () => {
  async function clipping() {
    const { pool, workers } = harness();
    const ready = pool.prewarm(true);
    workers[0].done(); workers[1].done();
    await ready;
    const clip = pool.tryClip({ masks: [], center: 35, owners: [] },
      { x: 0, y: 0, width: 512, height: 512 }, new AbortController().signal);
    const { port1, port2 } = new MessageChannel();
    const shared = vi.fn();
    const entry = {
      cacheKey: 'regular', seed: 42, timestamp: 1, ngPlus: 0, isNGP: false,
      worldSize: 70, worldCenter: 35, parallelWorlds: [0], tileLayers: [],
      biomeDataPixels: new ArrayBuffer(0), biomeDataW: 70, biomeDataH: 48,
      poisByPW: { '0,0': [{}] }, pixelScenesByPW: { '0,0': [] },
    };
    expect(pool.trySave(entry, shared)).toBeUndefined();
    const saved = pool.trySave(entry, shared, undefined, undefined, { layout: port2, layers: 1, worlds: [] });
    expect(shared).not.toHaveBeenCalled();
    expect(pool.stats).toMatchObject({ busy: 1, queued: 1, workers: 2 });
    return { pool, workers, saved, clip, close() { port1.close(); port2.close(); pool.dispose(); } };
  }

  it('sends a sealed snapshot after the masks without blocking a new layout', async () => {
    const { pool, workers: [owner, side], saved, clip, close } = await clipping();
    const layout = pool.runLayout({ pw: 0, fullPixels: true });
    expect(owner.messages.at(-1).kind).toBe('layout');
    const request = side.messages.at(-1);
    expect(request.kind).toBe('clip-data');
    side.onmessage({ data: { requestId: request.requestId, success: true, pw: 0, packed: { data: Uint32Array.of(1) } } });
    await clip;
    const write = side.messages.at(-1);
    expect(write.kind).toBe('snapshot');
    side.onmessage({ data: { requestId: write.requestId, success: true, pw: 0, saved: true } });
    owner.done();
    await Promise.all([layout, saved]);
    expect(pool.stats).toMatchObject({ busy: 0, queued: 0, workers: 2 });
    close();
  });

  it('returns a failed mask worker’s pending write for retry without replacing the owner', async () => {
    const { pool, workers, saved, clip, close } = await clipping();
    workers[1].done(false);
    await expect(clip).rejects.toThrow('bad seed');
    await expect(saved).rejects.toThrow('Snapshot worker unavailable');
    expect(pool.stats).toMatchObject({ busy: 0, queued: 0, workers: 1 });
    expect(workers[0].terminate).not.toHaveBeenCalled();
    close();
  });
});

describe('compiled layout scans', () => {
  const base = { pw: 0, seed: 42, fullPixels: true };
  const worlds = [0, -1, 1].map(pw => ({ ...base, pw }));
  function finish(worker: any, pw: number) {
    const { requestId } = worker.messages.at(-1);
    worker.onmessage({ data: { requestId, pw, success: true, count: 0, pages: [], pixelScenes: [] } });
  }

  it('leaves single workers, old browsers and cancelled generations on the original route', () => {
    expect(harness(1).pool.startCompiledLayout(base, worlds)).toBeUndefined();
    const { pool, workers } = harness(3);
    expect(pool.startCompiledLayout(base, worlds, AbortSignal.abort())).toBeUndefined();
    vi.stubGlobal('MessageChannel', undefined);
    try { expect(pool.startCompiledLayout(base, worlds)).toBeUndefined(); }
    finally { vi.unstubAllGlobals(); }
    expect(workers).toHaveLength(0);
    pool.dispose();
  });

  it.each([0, 1])('lets scanner %i take the queued world without changing result order', async first => {
    const { pool, workers } = harness(2);
    const { layout, packets } = pool.startCompiledLayout(base, worlds)!;
    const [owner, middle] = workers;
    const { outputs } = owner.messages[0];
    expect(pool.stats).toMatchObject({ workers: 2, busy: 2, queued: 1 });
    outputs[0].close();
    middle.messages[0].spawnInput.close();
    outputs[1].postMessage('west');
    owner.done();
    await layout;
    expect(pool.stats.queued).toBe(1);
    finish(workers[first], 1 - first);
    const west = workers[first].messages.at(-1);
    expect(west.pw).toBe(-1);
    await expect(new Promise(resolve => {
      west.spawnInput.onmessage = (event: MessageEvent) => resolve(event.data);
    })).resolves.toBe('west');
    outputs[1].close();
    west.spawnInput.close();
    finish(workers[1 - first], first);
    finish(workers[first], -1);
    expect((await Promise.all(packets)).map(p => p.pw)).toEqual([0, -1, 1]);
    expect(pool.stats).toMatchObject({ workers: 2, busy: 0, queued: 0, completed: 4 });
    pool.dispose();
  });

  it('transfers independent row channels, holds the layout slot and publishes original world order', async () => {
    const { pool, workers } = harness(3);
    const { layout, packets } = pool.startCompiledLayout(base, worlds)!;
    expect(workers).toHaveLength(3);
    const [owner, middle, west] = workers;
    const request = owner.messages[0];
    expect(request.follow.pw).toBe(1);
    const channels = [middle, west].map(w => w.messages[0].spawnInput as MessagePort);
    const reads = channels.map(port => new Promise(resolve => {
      port.onmessage = event => { port.close(); resolve(event.data); };
    }));
    for (let i = 0; i < 2; i++) request.outputs[i].postMessage(i);
    expect(await Promise.all(reads)).toEqual([0, 1]);
    for (const port of request.outputs) port.close();
    finish(west, -1);
    owner.done();
    expect(await layout).toMatchObject({ layers: [], spawns: [] });
    expect(pool.stats.busy).toBe(2);
    finish(owner, 1);
    finish(middle, 0);
    expect((await Promise.all(packets)).map(p => p.pw)).toEqual([0, -1, 1]);
    expect(pool.stats).toMatchObject({ busy: 0, queued: 0, completed: 4 });
    pool.dispose();
  });

  it.each(['failure', 'before layout', 'after layout'])('retires the whole scan on %s', async phase => {
    const { pool, workers } = harness(3);
    const controller = new AbortController();
    const { layout, packets } = pool.startCompiledLayout(base, worlds, controller.signal)!;
    if (phase === 'after layout') { workers[0].done(); await layout; }
    if (phase === 'failure') workers[0].done(false);
    else controller.abort();
    const settled = await Promise.allSettled([layout, ...packets]);
    expect(settled[0].status).toBe(phase === 'after layout' ? 'fulfilled' : 'rejected');
    expect(settled.slice(1).every(p => p.status === 'rejected')).toBe(true);
    expect(pool.stats).toMatchObject({ workers: 0, busy: 0, queued: 0 });
    for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
    pool.dispose();
  });
});
