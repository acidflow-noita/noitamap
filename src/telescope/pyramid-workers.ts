import { pyramidRows, type PyramidJob, type PyramidPoints, type PyramidWorld } from './pyramid-job';

type Samples = (Float32Array | undefined)[];
type Locations = (PyramidPoints | undefined)[];
const idle: Worker[] = [];
const limit = 3;
let expiry: ReturnType<typeof setTimeout> | undefined;
const createHelper = () => new Worker(new URL('./pyramid-worker.ts', import.meta.url), { type: 'module' });

/** Only a confirmed Regular miss requests the extra threads. The module
 * loads while the main scan is choosing rooms. There is no seed state
 * or completion message until the helper receives its first real job. */
export function primePyramidWorkers(helpers: number) {
  while (idle.length < Math.min(helpers, limit)) {
    let worker: Worker | undefined;
    try {
      worker = createHelper();
      worker.postMessage({ warm: true });
      release(worker);
      worker.onerror = event => {
        event.preventDefault();
        const index = idle.indexOf(worker!);
        if (index !== -1) idle.splice(index, 1);
        worker!.terminate();
      };
    } catch { worker?.terminate(); break; }
  }
}

function release(worker: Worker) {
  worker.onmessage = worker.onerror = worker.onmessageerror = null;
  if (idle.length >= limit) { worker.terminate(); return; }
  idle.push(worker);
  clearTimeout(expiry);
  expiry = setTimeout(() => { for (const w of idle.splice(0)) w.terminate(); }, 15000);
}

/** One batch per lease. A late reply from a timed-out worker cannot reach
 * a new seed. This path runs in the terrain worker, outside the UI thread. */
function sample(module: WebAssembly.Module, jobs: PyramidJob[], world?: PyramidWorld): Promise<Samples | Locations | undefined> {
  return new Promise(resolve => {
    let worker: Worker;
    try {
      worker = idle.pop() ?? createHelper();
    } catch { resolve(undefined); return; }
    let finished = false;
    const fail = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      worker.onmessage = worker.onerror = worker.onmessageerror = null;
      worker.terminate();
      resolve(undefined);
    };
    const timer = setTimeout(fail, 500);
    worker.onerror = event => { event.preventDefault(); fail(); };
    worker.onmessageerror = fail;
    worker.onmessage = ({ data }) => {
      if (finished) return;
      if (!Array.isArray(data) || data.length !== jobs.length || data.some((row, i) => {
        const { x, y, columns } = jobs[i];
        if (!world) return !(row instanceof Float32Array) || row.length !== pyramidRows * columns;
        if (row === undefined) return false;
        return !Array.isArray(row) || row.length > columns || row.some((p, j) =>
          !Number.isInteger(p?.x) || !Number.isInteger(p?.y) || p.x < x || p.x >= x + 512 ||
          p.y <= y || p.y >= y + pyramidRows || (j && p.x <= row[j - 1].x));
      })) {
        fail();
        return;
      }
      finished = true;
      clearTimeout(timer);
      release(worker);
      resolve(data);
    };
    try { worker.postMessage({ module, jobs, world }, jobs.map(job => job.input)); }
    catch { fail(); }
  });
}

/** Restore input order even if the last batch completes first. Missing rows
 * use the local sampler, which still owns the entire original lattice. */
export function samplePyramids(module: WebAssembly.Module, jobs: PyramidJob[], helpers: number, world: PyramidWorld): Promise<Locations>;
export function samplePyramids(module: WebAssembly.Module, jobs: PyramidJob[], helpers?: number): Promise<Samples>;
export async function samplePyramids(module: WebAssembly.Module, jobs: PyramidJob[], helpers = limit, world?: PyramidWorld) {
  const results = new Array<Float32Array | PyramidPoints | undefined>(jobs.length);
  const count = Math.min(helpers, limit, jobs.length);
  await Promise.all(Array.from({ length: count }, async (_, i) => {
    const part = jobs.filter((_, j) => j % count === i);
    const rows = await sample(module, part, world);
    rows?.forEach((row, j) => { results[i + j * count] = row; });
  }));
  return results;
}
