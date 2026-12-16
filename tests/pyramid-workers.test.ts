import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { primePyramidWorkers, samplePyramids } from '../src/telescope/pyramid-workers';
import { pyramidRows, type PyramidJob } from '../src/telescope/pyramid-job';

const module = new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0));
const workers: Helper[] = [];

class Helper {
  onmessage?: (e: { data: unknown }) => void;
  onmessageerror?: () => void;
  terminate = vi.fn();
  constructor() { workers.push(this); }
  jobs: PyramidJob[] = [];
  warmed = 0;
  postMessage(data: { jobs: PyramidJob[]; warm?: boolean }, transfer: ArrayBuffer[]) {
    if (data.warm) { this.warmed++; return; }
    this.jobs = structuredClone(data, { transfer }).jobs;
  }
  reply() {
    this.onmessage!({ data: this.jobs.map(row => new Float32Array(pyramidRows * row.columns).fill(row.x)) });
  }
}
const jobs = (n: number) => Array.from({ length: n }, (_, i) => ({
  x: 512 * i, y: 0, columns: 2 + i % 3, center: 17920, parameters: 1, input: new ArrayBuffer(8),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('Worker', Helper);
});
afterEach(() => {
  vi.runOnlyPendingTimers();
  workers.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('restores chunk order across out-of-order replies, reuses helpers and retires idle workers', async () => {
  const input = jobs(13);
  for (let run = 0; run < 2; run++) {
    const batch = structuredClone(input);
    const pending = samplePyramids(module, batch);
    expect(workers).toHaveLength(3);
    expect(batch.every(job => !job.input.byteLength)).toBe(true);
    for (const i of [2, 0, 1]) workers[i].reply();
    const result = await pending;
    expect(result.map(row => row?.[0])).toEqual(input.map(job => job.x));
  }
  vi.advanceTimersByTime(16000);
  for (const worker of workers) expect(worker.terminate).toHaveBeenCalledOnce();
});

it('retries only unavailable rows locally after a failed, late or truncated batch', async () => {
  const pending = samplePyramids(module, jobs(7));
  const late = workers[0].onmessage!;
  workers[1].onmessage!({ data: [new Float32Array(3), new Float32Array(4)] });
  workers[2].reply();
  vi.advanceTimersByTime(600);
  const result = await pending;
  expect(result[2]?.[0]).toBe(1024);
  expect(result[5]?.[0]).toBe(2560);
  for (const index of [0, 1, 3, 4, 6]) expect(result[index]).toBeUndefined();
  late({ data: [] });
  expect(workers[0].terminate).toHaveBeenCalledOnce();
  expect(workers[1].terminate).toHaveBeenCalledOnce();
  const next = samplePyramids(module, jobs(1));
  workers[2].onmessageerror!();
  expect((await next)[0]).toBeUndefined();
});

it('allows synchronous sampling when a browser refuses nested workers', async () => {
  vi.stubGlobal('Worker', class { constructor() { throw Error('unavailable'); } });
  const results = await samplePyramids(module, jobs(5));
  expect(results.length).toBe(5);
  expect(Array.from(results).every(row => row === undefined)).toBe(true);
});

it('reuses warmed workers and falls back on missing or invalid absolute positions', async () => {
  primePyramidWorkers(2);
  primePyramidWorkers(2);
  expect(workers.map(w => w.warmed)).toEqual([1, 1]);
  const input = jobs(4);
  const pending = samplePyramids(module, input, 2, {
    seed: 14, pixels: new Uint32Array(3360), covered: new Uint8Array(3360), GW: 3584, GH: 2457,
  });
  expect(workers).toHaveLength(2);
  for (const worker of workers) {
    const [first, next] = worker.jobs;
    const points = [{ x: first.x + 1, y: first.y + 1 }];
    worker.onmessage!({ data: [points, next.x === 1024 ? undefined : [{ x: next.x + 512, y: 12 }]] });
  }
  const points = await pending;
  expect(points[0]).toEqual([{ x: 1, y: 1 }]);
  expect(points[1]).toBeUndefined();
  expect(points[2]).toBeUndefined();
  expect(points[3]).toBeUndefined();
});
