import { createPixelTerrainOwnership } from './mountain-terrain-ownership';
import {
  createLiquidSurfacePainter,
  findLiquidSurfaces,
  loadLiquidMaterialIds,
} from "./liquid-surfaces";
import {
  getMaterialAtlas,
  materialTexelRGBA,
} from "noita-telescope-full-pixels/gl/material_atlas.js";
import { buildMatColorTable } from "noita-telescope-full-pixels/gl/engine_resources.js";
import { createStaticTerrainMask } from "./static-terrain-mask";
import { createTerrainEdges, type TerrainMaterialAt } from "./terrain-edges";
import type { WriteMaterialRow } from "./material-cache";
import {
  createBackgroundOwnership,
  sceneBiomeNames,
  BIOME_BACKGROUND_MAP,
  WORLD_HEIGHT,
} from "./terrain-policy";
import {
  compositeTerrain,
  copyTextureRow,
  loadTerrainBackgrounds,
  textureColor,
} from "./terrain-backgrounds";
import { createTerrainScenes, readRGBA, writeRGBA } from "./terrain-scenes";
import { CEILING_PLANT_ID, PYRAMID_COLOR, pyramidPlants } from "./pyramid-plants";
import { GRASS_ID, mineGrassAt } from "./mine-grass";
import type { GLTerrainGeneration } from "./gl-terrain-tile-source";

/** Sample a native material, including materials with a flat color or partial opacity. */
export function terrainMaterialColors(atlas: NonNullable<ReturnType<typeof getMaterialAtlas>>) {
  const colors = buildMatColorTable(atlas).data;
  return (id: number, x: number, y: number) => {
    const i = id * 4, entry = colors[i] & 255;
    if (entry) {
      const rgba = materialTexelRGBA(atlas, entry, x, y);
      return rgba === -1 ? 0 : rgba;
    }
    return (((colors[i] >> 8) << 24) | (colors[i + 1] << 16) | (colors[i + 2] << 8) | colors[i + 3]) >>> 0;
  };
}

/** One pixel pipeline for GPU tiles, CPU tiles and the native bake. The source
 * terrain stays separate from the background until scene air masks have erased
 * cells. The resulting image is then reduced, never regenerated at lower zoom. */
export async function createTerrainComposition(
  gen: GLTerrainGeneration,
  config: Record<string, any>,
  width: number,
  materialAt?: TerrainMaterialAt,
  lattice?: any,
  writeMaterialRow?: WriteMaterialRow,
) {
  const ownership = createPixelTerrainOwnership(
    gen.tileLayers,
    (gen.sourceBiomeData ?? gen.biomeData).pixels,
    gen.biomeData.pixels,
    config,
    width,
    gen.biomeData.ngPlusWallCells,
    gen.plane,
  );
  const backgroundOwnership = createBackgroundOwnership(
    ownership,
    gen.biomeData.pixels,
    config,
    gen.plane ?? 0,
    gen.isNGP,
  );
  const mountainSurface = ownership.names.map(name => name === 'mountain_left_stub' || name === 'mountain_right_stub');
  const sceneBackgroundName = (scene: { key: string; variantKey?: string }) =>
    sceneBiomeNames(scene).find((name) => BIOME_BACKGROUND_MAP[name]);
  const backgrounds = await loadTerrainBackgrounds([
    ...backgroundOwnership.names,
    ...(gen.sceneData?.scenes ?? [])
      .map(sceneBackgroundName)
      .filter((name): name is string => !!name),
  ]);
  const offsetY = (gen.plane ?? 0) * WORLD_HEIGHT;
  const backgroundTextures = backgroundOwnership.names.map(name => backgrounds.get(name));
  const scenes = gen.sceneData
    ? await createTerrainScenes(gen.sceneData, (scene, x, y) => {
        const name = sceneBackgroundName(scene);
        const texture = name ? backgrounds.get(name) : undefined;
        return texture
          ? textureColor(texture, x + width * 256, y - offsetY + 7168)
          : 0;
      })
    : null;
  const edges = await createTerrainEdges(gen, config, width, materialAt, writeMaterialRow);
  const staticMask = createStaticTerrainMask(gen.sceneData?.staticMasks);
  const liquidIds = await loadLiquidMaterialIds();
  const water = createLiquidSurfacePainter(
    findLiquidSurfaces(
      lattice ?? edges.lattice,
      liquidIds,
      width,
      offsetY,
    ),
    width * 512,
  );
  const materialColor = terrainMaterialColors(getMaterialAtlas()!);
  const grassOwner = offsetY === 0 ? ownership.names.indexOf("coalmine_alt") : -1;
  const pyramidOwner = offsetY === 0 ? ownership.names.indexOf("pyramid") : -1;
  const plants = pyramidOwner >= 0 ? new Map<number, ReturnType<typeof pyramidPlants>>() : undefined;
  function paintPlants(pixels: Uint8ClampedArray, x: number, y: number, w: number, h: number) {
    if (!plants) return;
    // Even a one-pixel tile needs the complete chunk's RNG sequence. Cache
    // only its sparse results, keyed by absolute chunk, not the wrapped map.
    for (let cy = Math.max(0, Math.floor(y / 512) + 14); cy < 48 && (cy - 14) * 512 < y + h; cy++) {
      for (let cx = Math.floor(x / 512); cx * 512 < x + w; cx++) {
        const index = cy * width + (((cx + width / 2) % width + width) % width);
        if (ownership.owners[index] !== pyramidOwner || (gen.biomeData.pixels[index] & 0xffffff) !== PYRAMID_COLOR) continue;
        const key = cx * 48 + cy;
        let anchors = plants.get(key);
        if (!anchors) {
          anchors = pyramidPlants(gen.seed, gen.biomeData.pixels, width, edges.sample,
            cx * 512, (cy - 14) * 512);
          plants.set(key, anchors);
          if (plants.size > 32) plants.delete(plants.keys().next().value!);
        }
        for (const { x: wx, y: wy } of anchors) {
          if (wx < x || wy < y || wx >= x + w || wy >= y + h) continue;
          const i = ((wy - y) * w + wx - x) * 4;
          if (pixels[i + 3] === 0) writeRGBA(pixels, i, materialColor(CEILING_PLANT_ID, wx, wy));
        }
      }
    }
  }
  const backgroundAt = (x: number, y: number) => {
    const owner = backgroundOwnership.at(x, y - offsetY);
    const texture =
      owner < 0 ? null : backgrounds.get(backgroundOwnership.names[owner]);
    return texture
      ? textureColor(texture, x + width * 256, y - offsetY + 7168)
      : 0;
  };
  const hasTerrain = (x: number, y: number, w: number, h: number) => {
    if (scenes?.contains(x, y, w, h)) return true;
    for (
      let cy = Math.max(0, Math.floor((y - offsetY + 7168 - 42) / 512));
      cy <= Math.min(47, Math.floor((y + h - 1 - offsetY + 7168 + 42) / 512));
      cy++
    )
      for (
        let cx = Math.floor((x + width * 256 - 42) / 512);
        cx <= Math.floor((x + w - 1 + width * 256 + 42) / 512);
        cx++
      )
        if (
          ownership.owners[cy * width + (((cx % width) + width) % width)] >= 0
        )
          return true;
    return false;
  };
  return {
    ownership,
    backgroundAt,
    edgeStats: edges.stats,
    contains(x: number, y: number, w: number, h: number) {
      if (scenes?.contains(x, y, w, h)) return true;
      for (
        let cy = Math.max(0, Math.floor((y - offsetY + 7168) / 512));
        cy <= Math.min(47, Math.floor((y + h - 1 - offsetY + 7168) / 512));
        cy++
      )
        for (
          let cx = Math.floor((x + width * 256) / 512);
          cx <= Math.floor((x + w - 1 + width * 256) / 512);
          cx++
        ) {
          const i = cy * width + (((cx % width) + width) % width);
          if (ownership.owners[i] >= 0 || backgroundOwnership.owners[i] >= 0 || ownership.mountainStubs?.has(i))
            return true;
        }
      return false;
    },
    finish(
      pixels: Uint8ClampedArray,
      x: number,
      y: number,
      w: number,
      h: number,
      mask?: Uint8Array,
      exactSurfaceColorAt?: (x: number, y: number) => number,
    ) {
      if (mask && mask.length !== w * h)
        throw new Error("Invalid terrain liquid mask dimensions");
      mask?.fill(0);
      const surfaceChanges = mask ? new Map<number, number>() : undefined;
      const background = new Uint8ClampedArray(pixels.length);
      for (let row = 0; row < h; row++) {
        const wy = y + row, localY = wy - offsetY, sy = localY + 7168;
        const cy = Math.floor(sy / 512);
        for (let col = 0; col < w;) {
          const sx = x + col + width * 256;
          const cx = Math.floor(sx / 512);
          const end = Math.min(w, col + (cx + 1) * 512 - sx);
          const cell = cy * width + ((cx % width + width) % width);
          const owner = ownership.owners[cell] ?? -1;
          const start = (row * w + col) * 4;
          if (owner === ownership.waterShore || ownership.mountainStubs?.has(cell) ||
              (exactSurfaceColorAt && mountainSurface[owner])) {
            // Water shores and mountain stubs can change ownership within a row.
            for (; col < end; col++) {
              const wx = x + col, i = (row * w + col) * 4;
              const pixelOwner = ownership.at(wx, localY);
              if (pixelOwner < 0) pixels.fill(0, i, i + 4);
              else if (exactSurfaceColorAt && mountainSurface[pixelOwner])
                writeRGBA(pixels, i, exactSurfaceColorAt(wx, wy));
              writeRGBA(background, i, backgroundAt(wx, wy));
            }
          } else {
            const length = end - col;
            if (owner < 0) pixels.fill(0, start, start + length * 4);
            const texture = backgroundTextures[backgroundOwnership.owners[cell]];
            if (texture) copyTextureRow(background, start, texture, sx, sy, length);
            if (owner >= 0 && owner === grassOwner) {
              for (let i = start, wx = x + col; wx < x + end; i += 4, wx++) {
                if (!pixels[i + 3] && mineGrassAt(wx, wy, edges.sample))
                  writeRGBA(pixels, i, materialColor(GRASS_ID, wx, wy));
              }
            }
            col = end;
          }
        }
      }
      water(pixels, x, y, w, h,
        (wx, wy) => ownership.at(wx, wy - offsetY) < 0 ? -1 : edges.sample(wx, wy),
        materialColor, surfaceChanges ? (pixel, id) => surfaceChanges.set(pixel, id) : undefined);
      paintPlants(pixels, x, y, w, h);
      scenes?.paint(pixels, background, x, y, w, h);

      if (hasTerrain(x, y, w, h))
        edges.paint(
          pixels,
          x,
          y,
          w,
          h,
          (wx, wy) =>
            ownership.at(wx, wy - offsetY) >= 0 || !!scenes?.paintsAt(wx, wy),
          mask ? { pixels: mask, ids: liquidIds, surfaceChanges } : undefined,
        );
      // Both protected authored solids and authored FORCE AIR are outside the
      // generated mask. Their independent fixed-art masks are supplied later.
      if (mask) clearStaticLiquidMask(mask, x, y, w, h, gen.sceneData?.staticMasks);
      staticMask.clear(pixels, x, y, w, h, true);
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] === 255 || background[i + 3] === 0) continue;
        writeRGBA(pixels, i, compositeTerrain(readRGBA(pixels, i), readRGBA(background, i)));
      }
      staticMask.clear(pixels, x, y, w, h);
      return pixels;
    },
  };
}

export function clearStaticLiquidMask(
  pixels: Uint8Array, x: number, y: number, w: number, h: number,
  masks: import("./static-terrain-mask").StaticTerrainMask[] = [],
) {
  for (const m of masks) {
    const x0 = Math.max(x, m.x), x1 = Math.min(x + w, m.x + m.width);
    const y0 = Math.max(y, m.y), y1 = Math.min(y + h, m.y + m.height);
    if (x0 >= x1 || y0 >= y1) continue;
    for (let wy = y0; wy < y1; wy++) for (let wx = x0; wx < x1; wx++) {
      const p = (wy - m.y) * m.width + wx - m.x;
      if (((m.bits[p >> 3] ?? 0) | (m.airBits?.[p >> 3] ?? 0)) & (1 << (p & 7)))
        pixels[(wy - y) * w + wx - x] = 0;
    }
  }
}
