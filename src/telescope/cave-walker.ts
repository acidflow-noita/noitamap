import { worldKernel } from './world-kernel';

type Settings = {
  sizeX: number; sizeY: number; caveStrength: number[]; caveChilds: number[];
  caveCount: number[]; surfaceCaves: number[]; surfaceCaveChilds: number[];
};
type Grid = { W: number; H: number; data: Float32Array };

const pair = (values: number[], a: number, b: number) =>
  values?.length === 2 && values[0] === a && values[1] === b;

function profile(cfg: Settings) {
  if (cfg.sizeX !== 512 || cfg.sizeY !== 256 || !pair(cfg.caveStrength, .2, 1) || !pair(cfg.caveChilds, 0, 2)) return;
  if (pair(cfg.caveCount, 10, 30) && pair(cfg.surfaceCaves, 1, 3) && pair(cfg.surfaceCaveChilds, 0, 4)) return 0;
  if (pair(cfg.caveCount, 50, 100) && pair(cfg.surfaceCaves, 7, 12) && pair(cfg.surfaceCaveChilds, 2, 7)) return 1;
}

/** One modifier texture at a time. Identical first-pass inputs share
 * the complete grid and outgoing RNG state. Each subsequent phase gets a
 * private copy because mountains and structures differ between biomes. */
export function caveWalker(kernel = worldKernel()) {
  const hooks = globalThis as Record<string, unknown>;
  if (!kernel?.cave_walk || hooks.CAVE_HOOK || hooks.STAMP_HOOK || hooks.PHASE_HOOK || hooks.PLACE_TRACE ||
      hooks.NOSPAWN || hooks.S8VARIANT || new Uint8Array(Uint32Array.of(1).buffer)[0] !== 1) return;
  const wasm = kernel;
  const saved = new Map<number, { state: number; end: number; values: Float32Array }>();
  return (settings: Settings, grid: Grid, random: { s: number }) => {
    const kind = profile(settings), state = random.s;
    if (kind === undefined || grid.W !== 512 || grid.H !== 256 || !(grid.data instanceof Float32Array) ||
        grid.data.length !== 512 * 256 || !Number.isInteger(state) || state < 1 || state > 0x7fffffff) return false;
    let result = saved.get(kind);
    if (result?.state !== state) {
      try {
        const end = wasm.cave_walk!(state, kind), offset = wasm.output_ptr();
        if (!end || !offset || offset % 4 || wasm.output_len() !== grid.data.byteLength) return false;
        const values = new Float32Array(wasm.memory.buffer, offset, grid.data.length).slice();
        result = { state, end, values };
        saved.set(kind, result);
      } catch { return false; }
    }
    grid.data.set(result.values);
    random.s = result.end;
    return true;
  };
}
