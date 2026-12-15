import { samplePyramidJob, type PyramidJob } from './pyramid-job';
import type { WorldKernel } from './world-kernel';

let kernel: WorldKernel | undefined;
self.onmessage = ({ data }: MessageEvent<{ module: WebAssembly.Module; jobs: PyramidJob[] }>) => {
  try {
    // Share compiled code. Each helper owns its memory and borrows no buffers
    // from another world or from the renderer.
    const engine = kernel ??= new WebAssembly.Instance(data.module).exports as WorldKernel;
    const results = data.jobs.map(job => samplePyramidJob(engine, job));
    const transfer = results.flatMap(row => row ? [row.buffer] : []);
    self.postMessage(results, { transfer });
  } catch {
    self.postMessage(null);
  }
};
