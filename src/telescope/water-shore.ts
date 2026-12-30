import { resolveCellFull } from "../worldgen/terrain/chunk-wobble.ts";
import flags from "../../lib/noita-telescope-vm/data/biome_flags.json" with { type: "json" };
import type { TerrainOwnership } from "./terrain-policy.ts";
import { WATER_SHORE_FLAG, SHORE_DONOR_FLAG } from "./terrain-shader-constants.ts";

export { WATER_SHORE_FLAG, SHORE_DONOR_FLAG };
const fixedEdges = new Set(flags.biomes
  .filter(biome => biome.noise_biome_edges === 0)
  .map(biome => Number(biome.color)));
export const hasEdgeNoise = (color: number) => !fixedEdges.has(color);

/** Captured Water, the Water Cave and the hourglass cavern have no Wang
 * region of their own. Only accept pixels resolved to an actual neighboring
 * generator. The remaining cells keep their captured backing terrain. */
export function withWaterShores(terrain: TerrainOwnership, pixels: Uint32Array, waterColor?: number,
  waterCaveColor?: number, hourglassColor?: number): TerrainOwnership {
  if (waterColor === undefined && waterCaveColor === undefined && hourglassColor === undefined) return terrain;
  const { width, owners, names } = terrain;
  const water = waterColor === undefined ? -1 : waterColor & 0xffffff;
  const cave = waterCaveColor === undefined ? -1 : waterCaveColor & 0xffffff;
  const hourglass = hourglassColor === undefined ? -1 : hourglassColor & 0xffffff;
  const height = owners.length / width;
  const shore = names.length, wall = names.indexOf("solid_wall");
  const isWangOwner = (id: number) => id >= 0 && id !== shore && id !== wall;
  for (let i = 0; i < owners.length; i++) {
    const color = pixels[i] & 0xffffff;
    if (owners[i] >= 0 || (color !== water && color !== cave && color !== hourglass)) continue;
    const col = i % width, row = Math.floor(i / width);
    for (let y = Math.max(0, row - 1); y <= Math.min(height - 1, row + 1) && owners[i] < 0; y++) {
      for (let x = col - 1; x <= col + 1; x++) {
        if (isWangOwner(owners[y * width + (x + width) % width])) {
          owners[i] = shore;
          break;
        }
      }
    }
  }
  if (!owners.includes(shore)) return terrain;
  names.push("water");
  const map = { w: width, colorAt: (x: number, y: number) => pixels[y * width + x] & 0xffffff };
  const cell = { cx: 0, cy: 0 };
  return {
    ...terrain,
    waterShore: shore,
    at(x, y) {
      const id = terrain.at(x, y);
      if (id !== shore) return id;
      resolveCellFull(map, x, y, hasEdgeNoise, cell);
      const resolved = owners[cell.cy * width + cell.cx];
      return isWangOwner(resolved) ? resolved : -1;
    },
  };
}

export function flagWaterShores(chunks: Uint16Array, terrain: TerrainOwnership) {
  if (terrain.waterShore === undefined) return;
  const wall = terrain.names.indexOf("solid_wall");
  for (let i = 0; i < chunks.length; i++) {
    const id = terrain.owners[i];
    if (id === terrain.waterShore) chunks[i] |= WATER_SHORE_FLAG;
    else if (id >= 0 && id !== wall) chunks[i] |= SHORE_DONOR_FLAG;
  }
}
