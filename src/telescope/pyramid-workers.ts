import { pyramidRows, type PyramidJob } from './pyramid-job';

type Samples = (Float32Array | undefined)[];
const idle: Worker[] = [];
const limit = 3;
let expiry: ReturnType<typeof setTimeout> | undefined;

function release(worker: Worker) {
  worker.onmessage = worker.onerror = worker.onmessageerror = null;
  if (idle.length >= limit) { worker.terminate(); return; }
  idle.push(worker);
  clearTimeout(expiry);
  expiry = setTimeout(() => { for (const w of idle.splice(0)) w.terminate(); }, 15000);
}

/** One batch per lease. A late reply from a timed-out worker cannot reach
 * a new seed. This path runs in the terrain worker, outside the UI thread. */
function sample(module: WebAssembly.Module, jobs: PyramidJob[]): Promise<Samples | undefined> {
  return new Promise(resolve => {
    let worker: Worker;
    try {
      worker = idle.pop() ?? new Worker(new URL('./pyramid-worker.ts', import.meta.url), { type: 'module' });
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
      if (!Array.isArray(data) || data.length !== jobs.length || data.some((row, i) =>
        !(row instanceof Float32Array) || row.length !== pyramidRows * jobs[i].columns)) {
        fail();
        return;
      }
      finished = true;
      clearTimeout(timer);
      release(worker);
      resolve(data);
    };
    try { worker.postMessage({ module, jobs }, jobs.map(job => job.input)); }
    catch { fail(); }
  });
}

/** Restore input order even if the last batch completes first. Missing rows
 * use the local sampler, which still owns the entire original lattice. */
export async function samplePyramids(module: WebAssembly.Module, jobs: PyramidJob[], helpers = limit): Promise<Samples> {
  const results: Samples = new Array(jobs.length);
  const count = Math.min(helpers, limit, jobs.length);
  await Promise.all(Array.from({ length: count }, async (_, i) => {
    const part = jobs.filter((_, j) => j % count === i);
    const rows = await sample(module, part);
    rows?.forEach((row, j) => { results[i + j * count] = row; });
  }));
  return results;
}
