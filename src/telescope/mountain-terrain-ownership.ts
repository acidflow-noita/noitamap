import { resolveCellFull } from '../../lib/noita-telescope-vm/js/engine_resolve/chunk_wobble.js';
import { K0 } from '../../lib/noita-telescope-vm/js/engine_resolve/topo0_resolve.js';
import biomeFlags from '../../lib/noita-telescope-vm/data/biome_flags.json';
import { mountainEdgePositions } from './mountain-edges';
import { createPlaneOwnership, WORLD_TOP, type TerrainOwnership, type VerticalPlane } from './terrain-policy';

const noisyBiomes = new Set(biomeFlags.biomes.filter(b => b.noise_biome_edges !== 0)
  .map(b => Number.parseInt(b.color, 16) & 0xffffff));
const hasBiomeNoise = (color: number) => noisyBiomes.has(color);
const isMine = (color: number) => color === 0xd57917 || color === 0xd56517;

/** Only the pixel renderers need Noita's irregular biome boundaries. Chunk
 * coverage and the map menu can use the lightweight rectangular ownership. */
export function createPixelTerrainOwnership(layers: any[], sourcePixels: Uint32Array, paintPixels: Uint32Array,
  config: Record<string, any>, width: number, ngPlusWallCells?: Uint16Array, plane: VerticalPlane = 0): TerrainOwnership {
  const base = createPlaneOwnership(layers, sourcePixels, paintPixels, config, width, ngPlusWallCells, plane);
  if (plane || sourcePixels !== paintPixels) return base;

  const map = { w: width, colorAt: (x: number, y: number) => sourcePixels[y * width + x] & 0xffffff };
  const mountainStubs = new Set<number>();
  const surfaceOwners = new Map<number, number>();
  for (let i = 0; i < sourcePixels.length; i++) {
    const color = sourcePixels[i] & 0xffffff;
    if (color !== 0x608080 && color !== 0xe08080) continue;
    const col = i % width, row = Math.floor(i / width);
    const left = (col + width - 1) % width;
    if (isMine(map.colorAt(left, row)) && base.owners[row * width + left] >= 0) {
      const name = color === 0x608080 ? 'mountain_left_stub' : 'mountain_right_stub';
      const id = base.names.indexOf(name);
      surfaceOwners.set(i, id >= 0 ? id : base.names.push(name) - 1);
    }
    for (let y = Math.max(0, row - 1); y <= Math.min(47, row + 1); y++) {
      for (let x = col - 1; x <= col + 1; x++) {
        const cx = (x + width) % width;
        if (isMine(map.colorAt(cx, y)) && base.owners[y * width + cx] >= 0) mountainStubs.add(i);
      }
    }
  }
  if (!mountainStubs.size) return base;
  const resolved = { cx: 0, cy: 0, color: 0 };
  return {
    ...base, mountainStubs,
    mountainEdges(left, top) {
      const sx = left + width * 256, sy = top - WORLD_TOP;
      const col = sx / 512, row = sy / 512;
      const tile = (dx: number, dy: number) => Math.max(0, Math.min(47, row + dy)) * width +
        ((col + dx) % width + width) % width;
      const i = tile(0, 0);
      if (!mountainStubs.has(i) || base.owners[i] >= 0) return;
      const neighbors = new Uint32Array(18);
      let at = 0;
      for (let y = -1; y <= 1; y++) for (let x = -1; x <= 1; x++) {
        const index = tile(x, y), color = sourcePixels[index] & 0xffffff;
        neighbors[at++] = color | (hasBiomeNoise(color) ? 0x1000000 : 0);
        neighbors[at++] = isMine(color) ? base.owners[index] + 1 : 0;
      }
      // Truncation toward zero gives the first column in western worlds
      // one less pixel of left-neighbour influence.
      return mountainEdgePositions(sx, sy, Math.ceil(K0.BLEND_DENOM) - Number(sx < 0),
        Math.max(0, Math.min(512, Math.floor(K0.SURFACE_BLEND_Y - top + .5))),
        surfaceOwners.get(i) ?? -1, neighbors);
    },
    at(worldX, localY) {
      const shiftedX = worldX + width * 256;
      const col = Math.floor(shiftedX / 512);
      const x = ((col % width) + width) % width;
      const y = Math.floor((localY - WORLD_TOP) / 512);
      if (y < 0 || y >= 48) return -1;
      const i = y * width + x;
      if (!mountainStubs.has(i) || base.owners[i] >= 0) return base.at(worldX, localY);
      resolveCellFull(map, worldX, localY, hasBiomeNoise, resolved);
      if (isMine(resolved.color)) return base.owners[resolved.cy * width + resolved.cx];
      // The depth blend uses the physical left neighbour even when the material
      // bands still belong to the stub. Clearing that Mines chunk for capture
      // changed the rock/soil choice. The stub's backdrop stays in the capture.
      const blendX = Math.trunc(shiftedX + 0.5) - col * 512;
      if (resolved.color === map.colorAt(x, y) && localY + 0.5 <= K0.SURFACE_BLEND_Y &&
          blendX < K0.BLEND_DENOM) return surfaceOwners.get(i) ?? -1;
      return -1;
    },
  };
}
