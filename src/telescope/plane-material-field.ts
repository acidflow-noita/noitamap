/** The 48 biome rows span 24,576 pixels. Their coverage grid holds 2,457
 * whole samples and wraps every 24,570 pixels. Sample it in world coordinates
 * so the six-pixel difference is retained in Heaven and Hell. */
import {
  CoverGrid,
  resolvePixel,
} from "noita-telescope-full-pixels/engine_resolve/topo2_resolve.js";
import {
  WANG_PARAMS_BY_ID,
  BIOME_ENGINE,
} from "noita-telescope-full-pixels/engine_resolve/engine_data.js";
import { selectComponentForCell } from "noita-telescope-full-pixels/engine_resolve/band_select.js";
import { resolveCellFull } from "noita-telescope-full-pixels/engine_resolve/chunk_wobble.js";

export function createPlaneMaterialField(
  lattice: any,
  pixels: Uint32Array,
  mapWidth: number,
) {
  const grid = new CoverGrid(lattice.GW, lattice.GH, lattice.cov, lattice.mat);
  return verticalMaterialSampler(grid, (x, y) => pixels[y * mapWidth + x] & 0xffffff, mapWidth);
}

export function verticalMaterialSampler(
  grid: { cval(x: number, y: number): number; mval(x: number, y: number): number },
  colorAt: (x: number, y: number) => number, mapWidth: number,
) {
  const table = new Map<number, any>(
    BIOME_ENGINE.map((b: any) => [b.color & 0xffffff, b]),
  );
  const params = WANG_PARAMS_BY_ID.map(
    ([scale, threshold, type]: number[]) => ({ scale, threshold, type }),
  );
  const map = { w: mapWidth, colorAt };
  const cell: any = {};
  const noise = (color: number) => table.get(color)?.noiseBiomeEdges !== false;
  const materialParams = (id: number) => params[id];
  return (x: number, y: number, interiorColor?: number): number => {
    // Each vertical map broadcasts a row, so clamping its physical row does
    // not change the biome; the horizontal wobble still needs absolute Y.
    if (interiorColor === undefined) resolveCellFull(map, x, y, noise, cell);
    const biome = table.get(interiorColor ?? cell.color);
    if (!biome?.supported || biome.topo !== 2) return -1;
    const hit = resolvePixel(grid, x, y, materialParams);
    if (hit.status === 1) return 0;
    if (hit.status === 2) return hit.mat;
    return Math.max(0, selectComponentForCell(biome, x, y, hit.density));
  };
}
