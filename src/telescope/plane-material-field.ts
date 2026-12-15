/** The 48 biome rows span 24,576 pixels. Their coverage grid holds 2,457
 * whole samples and wraps every 24,570 pixels. Sample it in world coordinates
 * so the six-pixel difference is retained in Heaven and Hell. */
import {
  CoverGrid,
  computeMaterialNoiseDensity,
  DEFAULT_PARAMS,
  K,
  resolvePixel,
} from "../../lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js";
import {
  WANG_PARAMS_BY_ID,
  BIOME_ENGINE,
} from "../../lib/noita-telescope-vm/js/engine_resolve/engine_data.js";
import { selectComponentForCell } from "../../lib/noita-telescope-vm/js/engine_resolve/band_select.js";
import { resolveCellFull } from "../../lib/noita-telescope-vm/js/engine_resolve/chunk_wobble.js";

type Grid = { cval(x: number, y: number): number; mval(x: number, y: number): number };
const params = WANG_PARAMS_BY_ID.map(
  ([scale, threshold, type]: number[]) => ({ scale, threshold, type }),
);
const materialParams = (id: number) => params[id];
const MIXED = -2;
export const BIOME_FILL = -1;

/** Classify four-by-four lattice cells together. For warp scales up to one,
 * lookupCoord displaces either axis by less than two cells. Its simplex
 * term is bounded by 3 * 40 * sqrt(5) * max(r * (0.5-r*r)^4) < 2.5.
 * Nearest-cell rounding and edge sampling each need one more cell.
 * A uniform halo therefore gives the exact same material and coverage at
 * every sample position. Mixed areas still use the original resolver. */
export function uniformBlocks(grid: Grid) {
  const row = new Map<number, number>();
  let lastY = NaN, lastX = NaN, lastValue = MIXED;
  function classify(blockX: number, blockY: number) {
    const left = blockX * 4;
    const top = blockY * 4;
    const id = grid.mval(left, top) - 1;
    const coverage = grid.cval(left, top);
    if (coverage !== 0 && coverage !== 1) return MIXED;
    const warp = id >= 1 ? (params[id] ?? DEFAULT_PARAMS) : DEFAULT_PARAMS;
    if (warp.scale > 1) return MIXED;
    const pad = warp.scale > 0 ? 4 : 2;
    for (let y = top - pad; y < top + 4 + pad; y++) {
      for (let x = left - pad; x < left + 4 + pad; x++) {
        if (grid.cval(x, y) !== coverage || grid.mval(x, y) !== id + 1) return MIXED;
      }
    }
    if (coverage < Math.fround(warp.threshold)) return 0;
    if (id >= 1) return id;
    return coverage === 1 ? BIOME_FILL : MIXED;
  }
  return (x: number, y: number) => {
    const sx = x + K.worldOffX, sy = y + K.worldOffY;
    // At very large coordinates float32 no longer preserves the native
    // grid's fractional pixel phase; defer those positions to lookupCoord.
    if (Math.abs(sx) >= 1048576 || Math.abs(sy) >= 1048576) return MIXED;
    // Each block spans four 10-pixel cells on each axis.
    const blockX = Math.floor(sx / 40), blockY = Math.floor(sy / 40);
    if (blockY !== lastY) {
      row.clear();
      lastY = blockY;
    } else if (blockX === lastX) return lastValue;
    lastX = blockX;
    const known = row.get(blockX);
    if (known !== undefined) {
      lastValue = known;
      return known;
    }
    lastValue = classify(blockX, blockY);
    if (row.size >= 128) row.clear();
    row.set(blockX, lastValue);
    return lastValue;
  };
}

export function createPlaneMaterialField(
  lattice: any,
  pixels: Uint32Array,
  mapWidth: number,
) {
  const grid = new CoverGrid(lattice.GW, lattice.GH, lattice.cov, lattice.mat);
  return verticalMaterialSampler(grid, (x, y) => pixels[y * mapWidth + x] & 0xffffff, mapWidth, uniformBlocks(grid));
}

export function verticalMaterialSampler(
  grid: Grid,
  colorAt: (x: number, y: number) => number, mapWidth: number,
  uniform?: (x: number, y: number) => number,
) {
  const table = new Map<number, any>(
    BIOME_ENGINE.map((b: any) => [b.color & 0xffffff, b]),
  );
  const map = { w: mapWidth, colorAt };
  const cell: any = {};
  const noise = (color: number) => table.get(color)?.noiseBiomeEdges !== false;
  return (x: number, y: number, interiorColor?: number): number => {
    // Each vertical map broadcasts a row, so clamping its physical row does
    // not change the biome; the horizontal wobble still needs absolute Y.
    if (interiorColor === undefined) resolveCellFull(map, x, y, noise, cell);
    const biome = table.get(interiorColor ?? cell.color);
    if (!biome?.supported || biome.topo !== 2) return -1;
    const material = uniform?.(x, y) ?? MIXED;
    if (material >= 0) return material;
    if (material === BIOME_FILL) {
      return Math.max(0, selectComponentForCell(biome, x, y, computeMaterialNoiseDensity(x, y, 1)));
    }
    const hit = resolvePixel(grid, x, y, materialParams);
    if (hit.status === 1) return 0;
    if (hit.status === 2) return hit.mat;
    return Math.max(0, selectComponentForCell(biome, x, y, hit.density));
  };
}
