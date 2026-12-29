import { cacheMaterialAt } from "./material-cache";
import { bottomElevatorColumns, elevatorInteriorCells, ELEVATOR_AIR_FLAG } from "./terrain-elevator";
import { createTerrainComposition } from "./terrain-composition";
import { createPlaneMaterialField } from "./plane-material-field";
import { WORLD_HEIGHT, WORLD_TOP } from "./terrain-metadata";
import { compositeTerrain } from "./terrain-backgrounds";
/** CPU execution of render-perf's material resolver and legacy shader fallbacks.
 * Imported only in the terrain worker after Telescope's data shims are installed.
 * All samples are at integer world pixels; the shared pyramid handles reduction.
 */
// @ts-ignore — fork JavaScript is resolved by Vite.
import { createMaterialField } from "noita-telescope-full-pixels/engine_resolve/material_field.js";
// @ts-ignore
import { resolveCellFull } from "noita-telescope-full-pixels/engine_resolve/chunk_wobble.js";
// @ts-ignore
import { BIOME_ENGINE } from "noita-telescope-full-pixels/engine_resolve/engine_data.js";
import { buildMatColorTable } from "./terrain-material-table";
import { buildEngineResources } from "./terrain-engine";
import { buildTerrainResources, NO_REGION } from "./terrain-resources";
import {
  buildChunkTextures,
  CHUNK_FLAG_FILL,
  CHUNK_FLAG_FG_DEFINED,
  CHUNK_FLAG_HAS_TILES,
} from "./terrain-chunks";
import {
  getMaterialAtlas,
  initMaterialAtlas,
  materialTexelRGBA,
  buildFillMaterialTable,
  buildPaletteMaterialTable,
} from "./terrain-material-atlas";
import {
  PALETTE_ALPHA_SKIP,
  PALETTE_ALPHA_CHUNK_FG,
  PALETTE_SIZE,
} from "./terrain-palette";
// @ts-ignore
import {
  chunkAtRasterTile,
  getTileOverlayBiome,
} from "noita-telescope-full-pixels/image_processing.js";
// @ts-ignore
import { GENERATOR_CONFIG } from "noita-telescope-full-pixels/generator_config.js";
// @ts-ignore
import {
  getWorldSize,
  getWorldCenter,
} from "noita-telescope-full-pixels/utils.js";
// @ts-ignore
import { updateSettings } from "noita-telescope-full-pixels/settings.js";
import type { GLTerrainGeneration } from "./gl-terrain-tile-source";

const mod = (value: number, size: number) => ((value % size) + size) % size;
const packed = (r: number, g: number, b: number, a: number) =>
  ((a << 24) | (r << 16) | (g << 8) | b) >>> 0;

type BakePowders = {
  build: typeof import('./cpu-baked-powders').bakedPowders;
  roofs: (Uint8Array | undefined)[];
};

export async function createCpuTerrain(gen: GLTerrainGeneration, bakePowders?: BakePowders) {
  updateSettings({
    recolorMaterials: true,
    clearSpawnPixels: true,
    enableEdgeNoise: true,
  });
  await initMaterialAtlas();
  const materialAtlas = getMaterialAtlas();
  if (!materialAtlas)
    throw new Error("Material textures did not load for CPU terrain");
  const mapWidth = getWorldSize(gen.isNGP, gen.gameMode);
  const centerPx = getWorldCenter(gen.isNGP, gen.gameMode) * 512;
  const worldWidth = mapWidth * 512;
  const worldStride =
    gen.isNGP || gen.gameMode === "nightmare" ? 64 * 512 - 8 : 70 * 512;
  const plane = gen.plane ?? 0,
    offsetY = plane * WORLD_HEIGHT;
  const engine = buildEngineResources(
    gen.tileLayers,
    gen.biomeData,
    GENERATOR_CONFIG,
    mapWidth,
  );
  const field = createMaterialField(
    gen.tileLayers,
    gen.biomeData,
    GENERATOR_CONFIG,
    mapWidth,
    gen.seed,
    { lattice: engine.lattice },
  );
  const planeMaterialAt = createPlaneMaterialField(engine.lattice, gen.biomeData.pixels, mapWidth);
  if (plane === 1) {
    const source = gen.sourceBiomeData ?? gen.biomeData;
    for (const i of elevatorInteriorCells(bottomElevatorColumns(gen.tileLayers, source.pixels, mapWidth), mapWidth))
      engine.chunk[i] |= ELEVATOR_AIR_FLAG;
  }
  const resources = buildTerrainResources(
    gen.tileLayers,
    gen.sourceBiomeData ?? gen.biomeData,
    {
      isNGP: gen.isNGP,
      gameMode: gen.gameMode,
      maxTextureSize: 16384,
      lut: { recolorMaterials: true, clearSpawnPixels: true },
    },
  );
  const chunks = buildChunkTextures(gen.biomeData, mapWidth);
  const materials = buildMatColorTable(materialAtlas).data;
  const fillMaterials = buildFillMaterialTable(
    materialAtlas,
    gen.biomeData,
    mapWidth,
  );
  const paletteMaterials = buildPaletteMaterialTable(
    materialAtlas,
    resources.palette,
  );
  const hasNoise = new Map<number, boolean | undefined>(
    BIOME_ENGINE.map((biome: any) => [
      biome.color & 0xffffff,
      biome.noiseBiomeEdges,
    ]),
  );
  const bmap = {
    w: mapWidth,
    colorAt: (x: number, y: number) =>
      (gen.biomeData.pixels[y * mapWidth + x] ?? 0) & 0xffffff,
  };
  const cell: any = {};
  const noiseEnabled = (color: number) => !!hasNoise.get(color);
  // The material field enables edge noise for unknown colours, while the
  // chunk flag lookup disables it. On a fully known map both resolve the
  // same wobbled cell, even at chunk corners and parallel-world seams.
  const sharedEdgeRules = gen.biomeData.pixels.every((pixel: number) =>
    typeof hasNoise.get(pixel & 0xffffff) === 'boolean');
  // A wobble needs a distinct, noise-enabled neighbour. Check once per chunk
  // so that a border inside a solid biome never probes the map per pixel.
  const canWobble = Uint8Array.from(gen.biomeData.pixels, (pixel, index) => {
    const color = pixel & 0xffffff;
    if (!noiseEnabled(color)) return 0;
    const col = index % mapWidth, row = Math.floor(index / mapWidth);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const neighbour = bmap.colorAt(mod(col + dx, mapWidth), Math.min(47, Math.max(0, row + dy)));
      if (neighbour !== color && noiseEnabled(neighbour)) return 1;
    }
    return 0;
  });
  const texture = (entry: number, x: number, y: number) => {
    const rgba = materialTexelRGBA(materialAtlas, entry, x, y);
    return rgba === -1 ? 0 : rgba;
  };
  const foreground = (index: number) => {
    const p = index * 4;
    return packed(
      chunks.fg[p],
      chunks.fg[p + 1],
      chunks.fg[p + 2],
      chunks.fg[p + 3],
    );
  };

  const raw = cacheMaterialAt(rawMaterialAt);
  const powders = bakePowders?.build(raw, engine.lattice, worldWidth, bakePowders.roofs, gen.sceneData);
  const materialCache = powders ?? raw;
  const composition = await createTerrainComposition(
    gen,
    GENERATOR_CONFIG,
    mapWidth,
    materialCache.materialAt,
    engine.lattice,
    materialCache.writeRow,
  );
  const ownership = composition.ownership;
  const hellRims = ownership.hellRims?.length ? new Set(ownership.hellRims) : undefined;
  function rawMaterialAt(x: number, worldY: number): number {
    const y = worldY - offsetY;
    if (y < -7168 || y >= 17408) return 0;
    let physicalCell = -1;
    if (plane === 1) {
      const cx = mod(Math.floor((x + centerPx) / 512), mapWidth);
      physicalCell = Math.floor((y + 7168) / 512) * mapWidth + cx;
      if (engine.chunk[physicalCell] & ELEVATOR_AIR_FLAG) return 0;
    }
    // The biome wobble can leave its physical cell only within 42 px of a
    // boundary. In the interior the material resolver already has the cell.
    const shiftedX = x + mapWidth * 256, shiftedY = worldY + 7168;
    const innerX = shiftedX & 511, innerY = shiftedY & 511;
    const interior = innerX >= 42 && innerX <= 470 && innerY >= 42 && innerY <= 470;
    const col = mod(shiftedX >> 9, mapWidth);
    let cellIndex = Math.min(47, Math.max(0, shiftedY >> 9)) * mapWidth + col;
    if (!interior && canWobble[cellIndex]) {
      resolveCellFull(bmap, x, worldY, noiseEnabled, cell);
      cellIndex = cell.cy * mapWidth + cell.cx;
    }
    const info = engine.chunk[cellIndex];
    if (info & 2048) return 0;
    // An unclaimed altar has no chunk of its own. Its Hell rim still samples
    // the neighboring Wang grid, including when the broadcast cell is fallback.
    if (((info >> 8) & 3) === 2 && !hellRims?.has(physicalCell)) return -1;
    const reuseCell = interior || sharedEdgeRules;
    // Mode 1 is a covered Wang cell. Its material sampler can reuse the
    // resolved biome and the uniform-lattice shortcut on either side of an edge.
    if (plane !== 0 || (reuseCell && ((info >> 8) & 3) === 1))
      return planeMaterialAt(x, worldY, reuseCell ? gen.biomeData.pixels[cellIndex] & 0xffffff : undefined);
    return field.materialAt(x, y);
  }

  function rawColorAt(x: number, y: number, worldY: number): number {
    if (y < -7168 || y >= 17408) return 0; // same supported vertical plane as GL
    const material = materialCache.materialAt(x, worldY);
    if (material === 0) return 0;
    if (material > 0) {
      const p = material * 4,
        entry = materials[p] & 255;
      return entry
        ? texture(entry, x, worldY)
        : packed(
            materials[p + 1],
            materials[p + 2],
            materials[p + 3],
            materials[p] >> 8,
          );
    }
    // Unsupported topology uses the existing legacy path, never a blank tile.
    const biome = getTileOverlayBiome(
      gen.biomeData,
      x,
      y,
      gen.isNGP,
      gen.gameMode ?? "normal",
      true,
    );
    const chunkIndex =
      Math.min(47, Math.max(0, biome.pos.y)) * mapWidth +
      mod(biome.pos.x, mapWidth);
    const flags = chunks.chunk[chunkIndex * 4 + 3];
    if (flags & CHUNK_FLAG_FILL) {
      const entry = fillMaterials[chunkIndex];
      return entry ? texture(entry, x, worldY) : foreground(chunkIndex);
    }
    if (biome.edgeNoiseIgnored || !(flags & CHUNK_FLAG_HAS_TILES)) return 0;
    const pw = Math.floor((x + centerPx) / worldWidth);
    const sx = x - pw * worldStride;
    const rx = mod(
      chunkAtRasterTile(Math.floor((sx + centerPx + 5) / 10)),
      mapWidth,
    );
    const ry = Math.min(
      47,
      Math.max(0, chunkAtRasterTile(Math.floor((y + 7168 + 5) / 10))),
    );
    const slot = resources.indirection.slots[ry * mapWidth + rx];
    if (slot === NO_REGION) return 0;
    const region = resources.regions[slot];
    const lx = mod(Math.floor((sx - region.worldOriginX) / 10), region.width);
    const ly = mod(Math.floor((y - region.worldOriginY) / 10), region.mapH);
    const index =
      resources.atlas.data[
        (region.atlasY + ly) * resources.atlas.width + region.atlasX + lx
      ];
    const p = index * 4,
      mode = resources.paletteLUT[p + 3];
    if (mode === PALETTE_ALPHA_SKIP) return 0;
    if (mode === PALETTE_ALPHA_CHUNK_FG)
      return flags & CHUNK_FLAG_FG_DEFINED ? foreground(chunkIndex) : 0;
    const entry = paletteMaterials[index];
    if (entry) return texture(entry, x, worldY);
    return packed(
      resources.paletteLUT[p],
      resources.paletteLUT[p + 1],
      resources.paletteLUT[p + 2],
      paletteMaterials[PALETTE_SIZE + index],
    );
  }

  function colorAt(x: number, worldY: number): number {
    const y = worldY - offsetY;
    const id = ownership.at(x, y);
    if (id < 0) return 0;
    const color = rawColorAt(x, y, worldY);
    return compositeTerrain(color, composition.backgroundAt(x, worldY));
  }

  return {
    mapWidth,
    centerPx,
    stats: resources.stats,
    edgeStats: composition.edgeStats,
    materialStats: materialCache.stats,
    prepareTile: powders && ((x: number, y: number, w: number, h: number) => {
      const top = Math.max(y, WORLD_TOP), bottom = Math.min(y + h, WORLD_TOP + WORLD_HEIGHT);
      if (top < bottom && composition.contains(x, top, w, bottom - top))
        return powders.prepare(x, top, w, bottom - top, (wx, wy) => ownership.at(wx, wy) >= 0);
    }),
    colorAt,
    materialAt: materialCache.materialAt,
    contains: composition.contains,
    finish: composition.finish,
    renderRows(
      x: number,
      y: number,
      width: number,
      fromRow: number,
      toRow: number,
      pixels: Uint8ClampedArray,
    ) {
      for (let py = fromRow; py < toRow; py++)
        for (let px = 0; px < width; px++) {
          const wy = y + py,
            ly = wy - offsetY;
          const rgba =
              ownership.at(x + px, ly) < 0 ? 0 : rawColorAt(x + px, ly, wy),
            i = (py * width + px) * 4;
          pixels[i] = (rgba >>> 16) & 255;
          pixels[i + 1] = (rgba >>> 8) & 255;
          pixels[i + 2] = rgba & 255;
          pixels[i + 3] = rgba >>> 24;
        }
    },
  };
}
