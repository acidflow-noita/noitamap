import Flatbush from "flatbush";
import {
  EDGE_DECAL_HALO,
  initEdgeDecalAtlas,
} from "noita-telescope-full-pixels/edge_decals.js";
import { createMaterialField } from "noita-telescope-full-pixels/engine_resolve/material_field.js";
import { sceneMaterialGrid, SCENE_UNTOUCHED } from "./scene-material-grid";
import { stampWorldMaterialTile } from "./scene-material-edges";
import { compositeTerrain } from "./terrain-backgrounds";
import { readRGBA, writeRGBA } from "./terrain-scenes";
import type { GLTerrainGeneration } from "./gl-terrain-tile-source";
import type { WriteMaterialRow } from "./material-cache";
export type TerrainMaterialAt = (x: number, worldY: number) => number;
export interface TerrainLiquidMask {
  pixels: Uint8Array;
  ids: ReadonlySet<number>;
  /** Pixel indices changed by surface leveling before pixel scenes paint. */
  surfaceChanges?: ReadonlyMap<number, number>;
}

/** Paint the existing render-perf EdgeGraphics pass into final leaf pixels,
 * not a zoom-gated overlay. The deterministic world-space pass includes a halo
 * so independent tile requests have the same neighborhood and stamp order.
 * The fork uses position-seeded decoration randomness, not a recovered capture
 * RNG stream; this restores the missing pass, not a claim of pixel-exact stamps. */
export async function createTerrainEdges(
  gen: GLTerrainGeneration,
  config: Record<string, any>,
  width: number,
  materialAt?: TerrainMaterialAt,
  writeRow?: WriteMaterialRow,
) {
  await initEdgeDecalAtlas();
  const field = materialAt
    ? null
    : createMaterialField(
        gen.tileLayers,
        gen.biomeData,
        config,
        width,
        gen.seed,
      );
  const sample = materialAt ?? ((x, y) => field!.materialAt(x, y));
  const edgeField = { seed: gen.seed, worldSize: width, biomeData: gen.biomeData };
  const scenes = gen.sceneData?.scenes ?? [];
  const index = scenes.length ? new Flatbush(scenes.length) : null;
  for (const scene of scenes)
    index!.add(scene.x, scene.y, scene.x + scene.width, scene.y + scene.height);
  index?.finish();
  const grids = new Map<number, ReturnType<typeof sceneMaterialGrid>>();
  const stats = { tiles: 0, stampedPixels: 0 };
  return {
    stats,
    sample,
    lattice: field?.lattice,
    paint(
      pixels: Uint8ClampedArray,
      x: number,
      y: number,
      w: number,
      h: number,
      canPaint: (x: number, y: number) => boolean,
      liquid?: TerrainLiquidMask,
    ) {
      if (liquid && liquid.pixels.length !== w * h)
        throw new Error("Invalid terrain liquid mask dimensions");
      const pad = EDGE_DECAL_HALO,
        pw = w + pad * 2,
        ph = h + pad * 2;
      const left = x - pad,
        top = y - pad;
      const materials = new Int16Array(pw * ph);
      for (let py = 0; py < ph; py++) {
        if (writeRow) {
          writeRow(left, top + py, materials, py * pw, pw);
        } else {
          for (let px = 0; px < pw; px++) materials[py * pw + px] = sample(left + px, top + py);
        }
      }
      const sceneGrids = (index?.search(left, top, left + pw, top + ph) ?? [])
        .sort((a, b) => a - b)
        .map((id) => {
          let grid = grids.get(id);
          if (!grid) {
            grid = sceneMaterialGrid(
              scenes[id],
              gen.sceneData!.sources[scenes[id].key],
            );
            grids.set(id, grid);
            while (grids.size > 128) grids.delete(grids.keys().next().value!);
          }
          return grid;
        });
      const decals = stampWorldMaterialTile(edgeField, materials, pw, ph, left, top, sceneGrids);
      const authoredAt = (wx: number, wy: number) => sceneGrids.some(scene => {
        const sx = wx - scene.x, sy = wy - scene.y;
        return sx >= 0 && sy >= 0 && sx < scene.width && sy < scene.height &&
          scene.grid[sy * scene.width + sx] !== SCENE_UNTOUCHED;
      });
      stats.tiles++;
      for (let py = 0; py < h; py++)
        for (let px = 0; px < w; px++) {
          const s = ((py + pad) * pw + px + pad) * 4,
            d = (py * w + px) * 4;
          // stampEdgeDecals has already replaced material IDs under scenes,
          // including FORCE AIR. No second material-resolution pass is needed.
          if (liquid)
            liquid.pixels[d / 4] = liquid.ids.has(materials[s / 4]) &&
              (canPaint(x + px, y + py) || authoredAt(x + px, y + py)) ? 255 : 0;
          if (!decals[s + 3] || !canPaint(x + px, y + py)) continue;
          writeRGBA(
            pixels,
            d,
            compositeTerrain(readRGBA(decals, s), readRGBA(pixels, d)),
          );
          stats.stampedPixels++;
        }
      for (const [pixel, material] of liquid?.surfaceChanges ?? []) {
        const wx = x + pixel % w, wy = y + Math.floor(pixel / w);
        // Leveling precedes scenes. An authored scene cell takes precedence,
        // even when FORCE AIR happens to equal the pre-scene material ID.
        if (!authoredAt(wx, wy))
          liquid!.pixels[pixel] = liquid!.ids.has(material) && canPaint(wx, wy) ? 255 : 0;
      }
    },
  };
}
