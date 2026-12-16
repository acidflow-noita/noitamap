import { samplePyramidJob, type PyramidJob, type PyramidWorld } from './pyramid-job';
import type { WorldKernel } from './world-kernel';

let kernel: WorldKernel | undefined;
self.onmessage = async ({ data }: MessageEvent<{ warm: true } | { module: WebAssembly.Module; jobs: PyramidJob[]; world?: PyramidWorld }>) => {
  if ('warm' in data) {
    void import('./pyramid-chunk').catch(() => {});
    return;
  }
  try {
    // Share compiled code. Each helper owns its memory and borrows no buffers
    // from another world or from the renderer.
    const engine = kernel ??= new WebAssembly.Instance(data.module).exports as WorldKernel;
    const { world } = data;
    if (world) {
      const { resolvePyramidChunk } = await import('./pyramid-chunk');
      self.postMessage(data.jobs.map(job => {
        try { return resolvePyramidChunk(engine, job, world); }
        catch { return undefined; }
      }));
      return;
    }
    const results = data.jobs.map(job => samplePyramidJob(engine, job));
    const transfer = results.flatMap(row => row ? [row.buffer] : []);
    self.postMessage(results, { transfer });
  } catch {
    self.postMessage(null);
  }
};
