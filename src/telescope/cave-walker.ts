import { worldKernel } from './world-kernel';

type Settings = {
  sizeX: number; sizeY: number; caveStrength: number[]; caveChilds: number[];
  caveCount: number[]; surfaceCaves: number[]; surfaceCaveChilds: number[];
};
type Grid = { W: number; H: number; data: Float32Array };
type ModifierSettings = Settings & {
  doBeginningPaths: boolean;
  mountainCount: number[]; mountainSize: number[];
  blobCount: number[]; blobStrength: number[]; blobRadius: number[];
  structures?: { countMin: number; countMax: number; templated: boolean }[];
};

const pair = (values: number[], a: number, b: number) =>
  values?.length === 2 && values[0] === a && values[1] === b;

function profile(cfg: Settings) {
  if (cfg.sizeX !== 512 || cfg.sizeY !== 256 || !pair(cfg.caveStrength, .2, 1) || !pair(cfg.caveChilds, 0, 2)) return;
  if (pair(cfg.caveCount, 10, 30) && pair(cfg.surfaceCaves, 1, 3) && pair(cfg.surfaceCaveChilds, 0, 4)) return 0;
  if (pair(cfg.caveCount, 50, 100) && pair(cfg.surfaceCaves, 7, 12) && pair(cfg.surfaceCaveChilds, 2, 7)) return 1;
}

const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
function disabled() {
  const hooks = globalThis as Record<string, unknown>;
  return !littleEndian || hooks.CAVE_HOOK || hooks.STAMP_HOOK || hooks.PHASE_HOOK ||
    hooks.PLACE_TRACE || hooks.NOSPAWN || hooks.S8VARIANT;
}

function validTarget(grid: Grid, state: number) {
  return grid.W === 512 && grid.H === 256 && grid.data instanceof Float32Array &&
    grid.data.length === 512 * 256 && Number.isInteger(state) && state >= 1 && state <= 0x7fffffff;
}

/** Reproduce all deterministic passes for a new grid. Leave both the destination
 * and RNG unchanged unless the complete native result is available. */
export function tryNativeModifierGrid(cfg: ModifierSettings, grid: Grid, random: { s: number }, kernel = worldKernel()) {
  if (!kernel?.cave_grid || disabled() || !validTarget(grid, random.s)) return false;
  const kind = profile(cfg);
  if (kind === undefined || cfg.doBeginningPaths !== true ||
      !(pair(cfg.mountainCount, 0, kind ? 15 : 3) || (!kind && pair(cfg.mountainCount, 0, 0))) ||
      !pair(cfg.mountainSize, 1, kind ? 10 : 5) || !pair(cfg.blobCount, kind ? 20 : 5, kind ? 55 : 15) ||
      !pair(cfg.blobStrength, kind ? 1.5 : 1, 3) || !pair(cfg.blobRadius, 1, 10)) return false;
  const structures = cfg.structures ?? [];
  if (!Array.isArray(structures) || structures.length > 32) return false;
  try {
    const length = 1 + structures.length * 3;
    const input = kernel.input_ptr(length);
    if (!input) return false;
    const dest = new Uint8Array(kernel.memory.buffer, input, length);
    dest[0] = 1;
    let index = 1;
    for (const { countMin, countMax, templated } of structures) {
      if (!Number.isInteger(countMin) || !Number.isInteger(countMax) || countMin < 0 ||
          countMax < countMin || countMax > 48 || typeof templated !== 'boolean') return false;
      dest[index++] = countMin;
      dest[index++] = countMax;
      dest[index++] = Number(templated);
    }
    const end = kernel.cave_grid(random.s, kind, cfg.mountainCount[1]);
    const offset = kernel.output_ptr();
    if (!end || !offset || offset % 4 || kernel.output_len() !== grid.data.byteLength) return false;
    grid.data.set(new Float32Array(kernel.memory.buffer, offset, grid.data.length));
    random.s = end;
    return true;
  } catch { return false; }
}

/** One modifier texture at a time. Identical first-pass inputs share
 * the complete grid and outgoing RNG state. Each subsequent phase gets a
 * private copy because mountains and structures differ between biomes. */
export function caveWalker(kernel = worldKernel()) {
  if (!kernel?.cave_walk || disabled()) return;
  const wasm = kernel;
  const saved = new Map<number, { state: number; end: number; values: Float32Array }>();
  return (settings: Settings, grid: Grid, random: { s: number }) => {
    const kind = profile(settings), state = random.s;
    if (kind === undefined || !validTarget(grid, state)) return false;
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
