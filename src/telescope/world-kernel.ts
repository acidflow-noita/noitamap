import { readMapAsset } from '../asset-transfer';

/** One instance per worker. The result buffer is borrowed only until the next
 * native call. No browser storage, shared memory or host imports are needed. */
export type WorldKernel = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  input_ptr(bytes: number): number;
  output_ptr(): number;
  output_len(): number;
  kernel_version(): number;
  marker_bounds?(): number;
  trap_mounts?(center: number, bands: number, count: number): number;
  lukki_poses?(width: number, steps: number, count: number): number;
  cave_walk?(state: number, profile: number): number;
  cave_grid?(state: number, profile: number, mountains: number): number;
  biome_layout?(seed: number, ng: number, mode: number): number;
  mountain_edges?(sx: number, sy: number, blendWidth: number, blendHeight: number, stub: number): number;
  clip_grid?(masks: number, planes: number, left: number, top: number, right: number, bottom: number, worldTop: number): number;
  atlas_begin(width: number, height: number): number;
  atlas_layer(x: number, y: number, width: number, height: number): number;
  atlas_finish(): number;
  scene_atlas?(width: number, height: number, entries: number, colors: number): number;
  scene_paint?(x: number, y: number, width: number, height: number, bands: number): number;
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
  liquid_runs?(): number;
};

let active: { kernel: WorldKernel; module: WebAssembly.Module } | undefined;
let preparation: Promise<boolean> | undefined;
export const worldKernel = () => active?.kernel;
export const worldKernelModule = () => active?.module;

async function loadKernel(bytes: ArrayBuffer) {
  return validateKernel(await WebAssembly.instantiate(bytes, {}));
}

function validateKernel({ instance, module }: WebAssembly.WebAssemblyInstantiatedSource) {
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

/** A helper can receive compiled code directly instead of fetching it again.
 * Use the same validated instance for the sampler and its nested calls. */
export function activateWorkerKernel(module: WebAssembly.Module): WorldKernel {
  if (!active) {
    active = validateKernel({ module, instance: new WebAssembly.Instance(module) });
    preparation = Promise.resolve(true);
  }
  return active.kernel;
}

// A dedicated worker shares the compiled code, never the page's instance
// or its linear memory. Give it a private port before its first job. A
// failed transfer must not enter the job protocol or abort that job.
export function shareWorldKernel(worker: Worker): Worker {
  if (!preparation || typeof MessageChannel === 'undefined') return worker;
  const { port1, port2 } = new MessageChannel();
  try {
    worker.postMessage({ worldKernelPort: port2 }, [port2]);
  } catch {
    port1.close(); port2.close();
    return worker;
  }
  void preparation.then(() => {
    // Let receiveWorldKernel close the channel after delivery. In Firefox,
    // closing the sender here can make an in-flight module fail to clone.
    try { port1.postMessage(active?.module); }
    catch { port1.postMessage(undefined); }
  });
  return worker;
}

let shared: Promise<WebAssembly.Module | undefined> | undefined;
export function receiveWorldKernel(data: unknown) {
  const port = (data as { worldKernelPort?: MessagePort })?.worldKernelPort;
  if (!port) return false;
  if (preparation || shared) { port.close(); return true; }
  shared = new Promise(resolve => {
    const finish = (module?: WebAssembly.Module) => {
      clearTimeout(timer);
      port.close();
      resolve(module);
    };
    const timer = setTimeout(finish, 30_000);
    port.onmessageerror = () => finish();
    port.onmessage = event => finish(event.data);
  });
  return true;
}

/** This is an optimization. A network failure, older embedded browser or a
 * policy that blocks WebAssembly must still use the exact reference path. */
export function prepareWorldKernel(): Promise<boolean> {
  return preparation ??= (async () => {
    if (typeof WebAssembly !== 'object' || typeof fetch !== 'function') return false;
    if (shared) {
      const module = await shared;
      shared = undefined;
      if (module) {
        try {
          activateWorkerKernel(module);
          return true;
        } catch { /* Keep the normal download and reference path. */ }
      }
    }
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
