import { K, lookupCoord, wangLookup } from 'noita-telescope-full-pixels/engine_resolve/topo2_resolve.js';
import type { TerrainScene } from './terrain-scenes';
import type { TileLayer } from './telescope-adapter';
import { createWorldWangGrid, latticeSamples, type SampledLattice } from './world-material-sampler';

export interface RoomGrid {
  center: number;
  left: number;
  top: number;
  cols: number;
  mat: Uint16Array;
}

/** The two vertical worlds reuse the main Wang grid. Keep the absolute
 * coordinates for warping and wrap only the material samples themselves. */
export function roomGrids(world: { worldSize: number; tileLayers: TileLayer[] }, lattice?: SampledLattice) {
  const center = world.worldSize * 256;
  const grid = lattice ? latticeSamples(lattice) : createWorldWangGrid(world.tileLayers, world.worldSize, 48).grid;
  return ({ x, y, width, height }: Pick<TerrainScene, 'x' | 'y' | 'width' | 'height'>): RoomGrid | undefined => {
    // The unit warp and nearest-cell rounding stay within the four-cell halo.
    const left = Math.floor((x + center) / 10) - 4, top = Math.floor((y + 7168) / 10) - 4;
    const cols = Math.ceil((x + center + width) / 10) + 4 - left;
    const rows = Math.ceil((y + 7168 + height) / 10) + 4 - top;
    const mat = new Uint16Array(cols * rows);
    let explicit = false;
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
      const value = grid.mval(left + i, top + j);
      mat[j * cols + i] = value;
      if (value > 1) explicit = true;
    }
    return explicit ? { center, left, top, cols, mat } : undefined;
  };
}

/** A white stencil sets coverage to one, even over open space. It still
 * consults the unit-warp Wang material before rolling biome bands. The
 * ordinary terrain sampler would discard an explicit ID in an empty cell. */
export function roomMaterialAt({ center, left, top, cols, mat }: RoomGrid) {
  const grid = { mval: (x: number, y: number) => mat[(y - top) * cols + x - left] };
  return (x: number, y: number) => {
    const [cx, cy] = lookupCoord(1, x + center - K.worldOffX, y);
    return wangLookup(grid, cx, cy);
  };
}
