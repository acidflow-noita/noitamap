import type { WorldKernel } from './world-kernel';

export const pyramidRows = 510;
export type PyramidWorld = { seed: number; pixels: Uint32Array; covered: Uint8Array; GW: number; GH: number };
export type PyramidPoints = { x: number; y: number }[];
export interface PyramidJob {
  x: number;
  y: number;
  center: number;
  parameters: number;
  columns: number;
  input: ArrayBuffer;
}

/** Copy out the result before a subsequent request can grow or reuse memory. */
export function readPyramidSamples(kernel: WorldKernel, x: number, y: number,
  center: number, parameters: number, columns: number) {
  if (!kernel.pyramid_samples(x, y, center, parameters, columns)) return;
  const ptr = kernel.output_ptr();
  if (!ptr || ptr % 4 || kernel.output_len() !== pyramidRows * columns * 4) return;
  return new Float32Array(kernel.memory.buffer, ptr, pyramidRows * columns).slice();
}

export function samplePyramidJob(kernel: WorldKernel, job: PyramidJob) {
  const ptr = kernel.input_ptr(job.input.byteLength);
  if (!ptr || ptr % 4) return;
  new Uint8Array(kernel.memory.buffer, ptr, job.input.byteLength).set(new Uint8Array(job.input));
  return readPyramidSamples(kernel, job.x, job.y, job.center, job.parameters, job.columns);
}
