import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TerrainWorkerPool,
  terrainWorkerLimit,
  type TerrainWorkerPort,
} from "../src/telescope/terrain-worker-pool";

class WorkerDouble implements TerrainWorkerPort {
  onmessage: Worker["onmessage"] = null;
  onerror: Worker["onerror"] = null;
  messages: { data: any; transfer: Transferable[] }[] = [];
  terminated = false;
  postMessage(data: any, transfer: Transferable[] = []) {
    this.messages.push({ data, transfer });
  }
  terminate() {
    this.terminated = true;
  }
  respond(data: any) {
    this.onmessage?.call(this as unknown as Worker, { data } as MessageEvent);
  }
  ready() {
    const { data } = this.messages.at(-1)!;
    expect(data.type).toBe("init");
    this.respond({
      id: data.id,
      type: "ready",
      mapWidth: 70,
      centerPx: 17920,
      stats: {},
    });
  }
  tile() {
    const { data } = this.messages.at(-1)!;
    expect(["render", "present"]).toContain(data.type);
    this.respond({
      id: data.id,
      type: "tile",
      width: data.width,
      height: data.height,
      pixels: new ArrayBuffer(data.width * data.height * 4),
    });
  }
}
const releases: (() => void)[] = [];
afterEach(() => {
  for (const release of releases.splice(0)) release();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
function fixture(limit = 4) {
  const workers: WorkerDouble[] = [];
  const pool = new TerrainWorkerPool(limit, () => {
    const w = new WorkerDouble();
    workers.push(w);
    return w;
  });
  const contexts = [0, -1, 1].map((plane) =>
    pool.context({
      plane,
      tileLayers: [{ buffer: new Uint8Array([1, 2, 3]).buffer }],
    }),
  );
  releases.push(() => contexts.forEach((c) => pool.release(c)));
  const render = (
    context = contexts[0],
    x = 0,
    priority = () => 0,
    signal = new AbortController().signal,
    pixels?: Uint8ClampedArray,
  ) =>
    pool.render(
      context,
      { x, y: 512, width: 2, height: 2, pixels },
      signal,
      priority,
    );
  return { workers, pool, contexts, render };
}
describe("page-wide terrain worker pool", () => {
  it("runs multiple tiles simultaneously without multiplying the cap per plane", async () => {
    const { pool, contexts, workers, render } = fixture(4);
    const jobs = Array.from({ length: 7 }, (_, i) =>
      render(contexts[i % 3], i),
    );
    expect(workers).toHaveLength(4);
    workers.forEach((w) => w.ready());
    expect(pool.stats).toMatchObject({ busy: 4, queued: 3, peakRendering: 4 });
    // No tile has completed, yet four real render requests have been sent.
    expect(workers.map((w) => w.messages.at(-1)!.data.type)).toEqual([
      "render",
      "render",
      "render",
      "render",
    ]);
    while (pool.stats.busy) {
      for (const w of workers.filter((w) => !w.terminated)) {
        const message = w.messages.at(-1)?.data;
        if (message?.type === "init") w.ready();
        else if (["render", "present"].includes(message?.type)) {
          w.tile();
          // Mark a completed idle slot so this test doesn't replay its response.
          if (w.messages.at(-1)?.data === message)
            w.messages.push({ data: { type: "test-idle" }, transfer: [] });
        }
      }
    }
    expect(await Promise.all(jobs)).toHaveLength(7);
    expect(pool.stats).toMatchObject({ workers: 4, completed: 7, queued: 0 });
  });
  it("reuses initialized resources and reprioritizes queued tiles as the viewport moves", async () => {
    const { pool, contexts, workers, render } = fixture(1);
    const first = render(contexts[0], 0);
    workers[0].ready();
    let near = 100,
      far = 200;
    const a = render(contexts[0], 1, () => near),
      b = render(contexts[0], 2, () => far);
    far = -10;
    workers[0].tile();
    await first;
    expect(workers[0].messages.at(-1)!.data.x).toBe(2);
    workers[0].tile();
    await b;
    expect(workers[0].messages.at(-1)!.data.x).toBe(1);
    workers[0].tile();
    await a;
    expect(
      workers[0].messages.filter((m) => m.data.type === "init"),
    ).toHaveLength(1);
    expect(pool.stats.completed).toBe(3);
  });
  it("clones source buffers for every worker and transfers only disposable tile pixels", async () => {
    const { contexts, workers, render } = fixture(2);
    const a = render(),
      pixels = new Uint8ClampedArray(16),
      b = render(contexts[0], 1, () => 0, new AbortController().signal, pixels);
    expect(workers).toHaveLength(2);
    for (const w of workers) {
      expect(w.messages[0].transfer).toEqual([]);
      w.ready();
    }
    expect(contexts[0].generation.tileLayers[0].buffer.byteLength).toBe(3);
    expect(workers[1].messages.at(-1)!.data.type).toBe("present");
    expect(workers[1].messages.at(-1)!.transfer).toEqual([pixels.buffer]);
    workers.forEach((w) => w.tile());
    await Promise.all([a, b]);
  });
  it("does not let an aborted tile cancel independent work on another worker", async () => {
    const { pool, contexts, workers, render } = fixture(2),
      controller = new AbortController();
    const a = render(contexts[0], 0, () => 0, controller.signal),
      b = render(contexts[0], 1);
    workers.forEach((w) => w.ready());
    controller.abort();
    await expect(a).rejects.toMatchObject({ name: "AbortError" });
    expect(workers[0].messages.at(-1)!.data.type).toBe("cancel");
    workers[0].respond({
      id: workers[0].messages.at(-1)!.data.id,
      type: "cancelled",
    });
    workers[1].tile();
    await b;
    expect(pool.stats.busy).toBe(0);
  });
  it("cancels queued work and terminates all workers on a seed change", async () => {
    const { pool, contexts, workers, render } = fixture(2);
    const jobs = [render(), render(), render()];
    const results = Promise.allSettled(jobs);
    pool.release(contexts[0]);
    expect((await results).every((r) => r.status === "rejected")).toBe(true);
    expect(workers.every((w) => w.terminated)).toBe(true);
    expect(pool.stats).toMatchObject({ busy: 0, workers: 0, queued: 0 });
    workers[0].respond({ id: 1, type: "ready" }); // stale replies cannot restart old work
    expect(pool.stats.workers).toBe(0);
  });
  it("rejects worker startup failures rather than leaving initialization hanging", async () => {
    vi.useFakeTimers();
    const { pool, contexts, workers } = fixture(1);
    const pending = pool.ready(contexts[0], new AbortController().signal);
    const check = expect(pending).rejects.toThrow("initialization timed out");
    await vi.advanceTimersByTimeAsync(60001);
    await check;
    expect(workers[0].terminated).toBe(true);
    expect(pool.stats.busy).toBe(0);
  });
  it("retains only idle workers between seeds and releases every worker on exit", async () => {
    const { pool, contexts, workers, render } = fixture(2);
    const idle = render(), busy = render();
    const rejected = expect(busy).rejects.toMatchObject({ name: "AbortError" });
    workers.forEach(w => w.ready());
    workers[0].tile();
    await idle;
    pool.release(contexts[0], undefined, true);
    await rejected;
    expect(workers[0].messages.at(-1)?.data.type).toBe("reset");
    expect(workers[1].terminated).toBe(true);
    const next = render(contexts[1]);
    expect(workers).toHaveLength(2);
    expect(workers[0].messages.at(-1)?.data.generation).toBe(contexts[1].generation);
    workers[0].ready();
    workers[0].tile();
    await next;
    pool.release(contexts[1], undefined, true);
    pool.dispose();
    expect(workers.every(w => w.terminated)).toBe(true);
    expect(pool.stats.workers).toBe(0);
  });
});
describe("hardware/memory worker budget", () => {
  beforeEach(() => vi.stubGlobal("navigator", {}));
  it.each([
    [1, 8, 1],
    [2, 8, 1],
    [4, 8, 3],
    [8, 8, 6],
    [16, 8, 6],
    [32, 8, 6],
    [16, 4, 2],
    [16, 2, 1],
    [8, undefined, 4],
    [undefined, undefined, 3],
    [NaN, NaN, 3],
  ])(
    "uses a bounded total pool for cores=%s, memory=%s",
    (cores, memory, wanted) =>
      expect(terrainWorkerLimit(cores, memory)).toBe(wanted),
  );
});

it('pipelines only one more edge on the same worker and releases both jobs on a seed change', async () => {
  const { workers, pool } = fixture(1);
  const context = pool.context({ kind: 'world-edges' });
  const signal = new AbortController().signal;
  const ready = pool.ready(context, signal);
  const worker = workers[0];
  worker.ready();
  await ready;
  const edge = (x: number) => pool.render(context, { x, y: 0, width: 256, height: 256, queueEdge: true }, signal, () => 0);
  const first = edge(0), second = edge(256), third = edge(512);
  const sent = () => worker.messages.slice(1).map(({ data }) => data.x);
  expect(sent()).toEqual([0, 256]);
  const tile = { type: 'tile', id: worker.messages[1].data.id };
  worker.respond(tile);
  expect(await first).toEqual(tile);
  expect(sent()).toEqual([0, 256, 512]);
  pool.release(context);
  for (const job of [second, third]) await expect(job).rejects.toMatchObject({ name: 'AbortError' });
  expect(worker.terminated).toBe(true);
});

it('primes edge modules only for known work and keeps the terrain pool bounded', async () => {
  const workers: WorkerDouble[] = [];
  const pool = new TerrainWorkerPool(2, () => {
    const worker = new WorkerDouble();
    workers.push(worker);
    return worker;
  });
  pool.prepareEdgeWorkers(0);
  expect(workers).toHaveLength(0);
  pool.prepareEdgeWorkers(1);
  pool.prepareEdgeWorkers(1);
  expect(workers).toHaveLength(1);
  expect(workers[0].messages).toEqual([{ data: { type: 'prepare-edges' }, transfer: [] }]);
  const context = pool.context({ kind: 'world-edges' });
  const pending = pool.ready(context, new AbortController().signal);
  pool.prepareEdgeWorkers(99);
  expect(workers).toHaveLength(2);
  expect(workers[0].messages.at(-1)?.data.type).toBe('init');
  expect(workers[1].messages[0].data.type).toBe('prepare-edges');
  workers[0].ready();
  await pending;
  pool.dispose();
  expect(workers.every(w => w.terminated)).toBe(true);
});

it('installs fresh edge inputs with the first patch and transfers only its private halo', async () => {
  const { workers, pool } = fixture(1);
  const generation = { kind: 'world-edges', seed: 12, inlineEdges: true, pixels: Uint32Array.of(8), covered: Uint8Array.of(1) };
  const context = pool.context(generation);
  const signal = new AbortController().signal;
  const request = () => ({
    x: 100, y: 200, width: 2, height: 2,
    window: { cov: Float32Array.of(0.5), mat: Uint16Array.of(11) },
  });
  const patch = request();
  const first = pool.render(context, patch, signal, () => 0);
  const msg = workers[0].messages[0];
  expect(msg.data).toMatchObject({ type: 'render', generation });
  expect(msg.transfer).toEqual([patch.window.cov.buffer, patch.window.mat.buffer]);
  const copy = structuredClone(msg.data, { transfer: msg.transfer });
  expect(copy.window.mat[0]).toBe(11);
  expect(generation.pixels[0]).toBe(8);
  workers[0].tile();
  await first;
  const next = pool.render(context, request(), signal, () => 0);
  expect(workers[0].messages[1].data.generation).toBeUndefined();
  workers[0].tile();
  await next;
  pool.release(context, undefined, true);
  expect(workers[0].messages[2].data.type).toBe('reset');
  pool.dispose();
});
