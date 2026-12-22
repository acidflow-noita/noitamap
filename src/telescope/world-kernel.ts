import { readMapAsset } from '../asset-transfer';

/** One instance per worker. The result buffer is borrowed only until the next
 * native call. No browser storage, shared memory or host imports are needed. */
export type WorldKernel = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  input_ptr(bytes: number): number;
  output_ptr(): number;
  output_len(): number;
  kernel_version(): number;
  trap_mounts?(center: number, bands: number, count: number): number;
  lukki_poses?(width: number, steps: number, count: number): number;
  cave_walk?(state: number, profile: number): number;
  clip_grid?(masks: number, planes: number, left: number, top: number, right: number, bottom: number, worldTop: number): number;
  atlas_begin(width: number, height: number): number;
  atlas_layer(x: number, y: number, width: number, height: number): number;
  atlas_finish(): number;
  pyramid_samples(x: number, y: number, center: number, parameters: number, columns: number): number;
  edge_samples(x: number, y: number, center: number, left: number, top: number, params: number): number;
  scene_bands?(x: number, y: number, width: number, height: number, count: number,
    center: number, left: number, top: number, cols: number): number;
  spawn_projection(width: number, count: number, shift: number, flags: number, slots: number, seed: number): number;
  material_table(): number;
  material_region(width: number, height: number, spawnCount: number): number;
  material_grid(columns: number, rows: number, spans: number): number;
  material_grid_begin(rows: number, count: number): number;
  material_grid_copy(width: number, height: number, source: number, dest: number, stride: number, cols: number, rows: number): number;
  material_grid_finish(columns: number, rows: number): number;
};

let active: { kernel: WorldKernel; module: WebAssembly.Module } | undefined;
let preparation: Promise<boolean> | undefined;
export const worldKernel = () => active?.kernel;
export const worldKernelModule = () => active?.module;

async function loadKernel(bytes: ArrayBuffer) {
  const { instance, module } = await WebAssembly.instantiate(bytes, {});
  const exports = instance.exports as WorldKernel;
  if (!(exports.memory instanceof WebAssembly.Memory) || exports.kernel_version() !== 1 ||
      !['input_ptr', 'output_ptr', 'output_len', 'material_table', 'material_region', 'material_grid',
        'material_grid_begin', 'material_grid_copy', 'material_grid_finish',
        'wang_template', 'wang_mines_overlay', 'wang_room_colors', 'wang_region', 'wang_scan',
        'atlas_begin', 'atlas_layer', 'atlas_finish', 'pyramid_samples', 'spawn_projection', 'edge_samples']
        .every(name => typeof exports[name] === 'function'))
    throw new Error('Unexpected world generation module');
  return { kernel: exports, module };
}

export async function instantiateWorldKernel(bytes: ArrayBuffer): Promise<WorldKernel> {
  return (await loadKernel(bytes)).kernel;
}

/** This is an optimization. A network failure, older embedded browser or a
 * policy that blocks WebAssembly must still use the exact reference path. */
export function prepareWorldKernel(): Promise<boolean> {
  return preparation ??= (async () => {
    if (typeof WebAssembly !== 'object' || typeof fetch !== 'function') return false;
    try {
      const url = new URL('./worldgen.wasm', import.meta.url);
      const bytes = await readMapAsset(signal => fetch(url, { cache: 'force-cache', signal }),
        async response => response.ok ? response.arrayBuffer() : undefined, { retry: false });
      if (!bytes) return false;
      active = await loadKernel(bytes);
      performance.mark?.('noitamap.worldgen.loaded');
      return true;
    } catch {
      return false;
    }
  })();
}
