import { TEMPLE_CRYSTAL_VERSION } from "./temple-crystals";
import { captureWorlds } from "./world-coverage";
import { serializeTileLayer, restoreTileLayer } from "./tile-layer-cache";
import { setFullPixelTerrainForBake } from "../renderer_settings";
import { prepareTerrainPlane } from "./terrain-planes";
import { BASIN_VERSION, basinArt } from "../liquids/basin-art";
import { basinPlacements, EMPTY_BASIN, type BasinPlacements } from "../liquids/basin-placements";
import type { EntrancePixels } from "../liquids/entrance-pixels";
import type { GenerationResult } from "./telescope-adapter";
import { readRGBA, writeRGBA, type TerrainSceneData } from "./terrain-scenes";
import { compositeTerrain } from "./terrain-backgrounds";
import {
  TERRAIN_VERSION,
  WORLD_TOP,
  WORLD_HEIGHT,
  type VerticalPlane,
} from "./terrain-metadata";

// The neutral Regular capture has neither a ring nor an upper liquid.
// Keep only source rectangles in the snapshot, including the dry variant.
function prepareBasins(placements: BasinPlacements) {
  const { width, height, sheetHeight, variants, offset } = basinArt;
  const rooms = [];
  for (const room of placements.values()) {
    if (!room) continue;
    const index = variants.findIndex(suffix => EMPTY_BASIN + suffix === room.key);
    if (index < 0) throw new Error("Missing basin artwork for " + room.key);
    rooms.push({ x: room.x + basinArt.x, y: room.y + basinArt.y, sourceY: offset + index * height });
  }
  return { version: BASIN_VERSION, width, height, sheetHeight, rooms };
}

// Resolve each dry entrance once, before the first tile is distributed. Its
// source and landing can end up in different workers on opposite sides of a seam.
async function prepareEntrances(gen: GenerationResult, sceneData: TerrainSceneData,
  liveBasins: BasinPlacements): Promise<EntrancePixels[]> {
  const { GENERATOR_CONFIG } = await import('noita-telescope-full-pixels/generator_config.js');
  const { buildEngineResources } = await import('./terrain-engine');
  const { createPixelTerrainOwnership } = await import('./mountain-terrain-ownership');
  const { createWorldMaterialSampler } = await import('./world-material-sampler');
  const { ensurePixelSceneData } = await import('./scene-inputs');
  const { entranceGravity } = await import('../liquids/simulation/entrance-gravity');
  const { entrancePixels } = await import('../liquids/entrance-pixels');
  const { tileLayers, biomeData, worldSize } = gen;
  const { lattice } = buildEngineResources(tileLayers, biomeData, GENERATOR_CONFIG, worldSize);
  const owner = createPixelTerrainOwnership(tileLayers, biomeData.pixels, biomeData.pixels,
    GENERATOR_CONFIG, worldSize);
  const patches = await entranceGravity({
    seed: gen.seed, lattice, biomePixels: biomeData.pixels, sceneData, liveBasins,
    loadScene: key => ensurePixelSceneData(key, { art: false }),
    materialAt: createWorldMaterialSampler(gen, lattice, true),
    owned: (x, y) => owner.at(x, y) >= 0,
  });
  const painted = await entrancePixels(patches);
  if (painted.length !== patches.length) throw Error('Missing entrance material artwork');
  return painted;
}

// Static FORCE AIR has already cleared the source and its wet mask. Deposit
// straight-alpha material over the biome, leaving the altar atlas behind it.
function paintEntrance(image: EntrancePixels, pixels: Uint8ClampedArray, x: number, y: number,
  width: number, height: number, mask?: Uint8Array) {
  const left = Math.max(image.x, x), right = Math.min(image.x + image.width, x + width);
  const top = Math.max(image.y, y), bottom = Math.min(image.y + image.height, y + height);
  if (left >= right || top >= bottom) return;
  for (let wy = top; wy < bottom; wy++) {
    let src = (wy - image.y) * image.width + left - image.x, dst = (wy - y) * width + left - x;
    for (let wx = left; wx < right; wx++, src++, dst++) {
      if (!image.pixels[src * 4 + 3]) continue;
      writeRGBA(pixels, dst * 4, compositeTerrain(readRGBA(image.pixels, src * 4), readRGBA(pixels, dst * 4)));
      if (mask) mask[dst] = image.wetBits[src >> 3] & (1 << (src & 7)) ? 255 : 0;
    }
  }
}

/** Exactly one seed/POI generation. Main and vertical terrain data are exported
 * read-only to all native renderer workers rather than regenerated per tile. */
export async function prepareBake(seed: number, mode: "regular" | "nightmare" | "ng-plus" | "classic" = "regular",
  skyStartedAt?: number, powders = mode === "regular", basins = mode === "regular", backend = "cpu") {
  // Offline baking must select the full generation fork explicitly. Browser
  // preferences (including old saved opt-ins) no longer control this mode.
  setFullPixelTerrainForBake(true);
  const { generateDynamicMap } = await import("./telescope-adapter");
  const generation = await generateDynamicMap({
    seed,
    skyStartedAt,
    gameMode: mode === "nightmare" ? "nightmare" : "normal",
    ngPlus: mode === "ng-plus" ? 1 : 0,
    dailySeed: mode === "regular" || mode === "ng-plus",
    unlocks: null,
    parallelWorlds: mode === "regular" || mode === "classic" ? [0, -1, 1] : captureWorlds(mode, mode === "ng-plus"),
  });
  const { serializeGenerationForBake, CREATURE_SPRITES_VERSION } = await import("./baked-generation");
  const { liquidTerrainLayers, loadLiquidMaterialIds } = await import("./liquid-surfaces");
  const { GENERATOR_CONFIG } = await import("noita-telescope-full-pixels/generator_config.js");
  const tables = await import("noita-telescope-full-pixels/engine_resolve/lattice_builder.js");
  // All three planes share one Wang layout. Preserve the original spawn
  // markers for metadata and decoration, just as the live upload does.
  const tileLayers = liquidTerrainLayers(generation.tileLayers, GENERATOR_CONFIG, tables, await loadLiquidMaterialIds());
  const terrain = { ...generation, tileLayers };
  const planes: Record<string, any> = {};
  for (const plane of [0, -1, 1] as VerticalPlane[]) {
    const data = await prepareTerrainPlane(terrain, plane);
    planes[String(plane)] = {
      seed,
      isNGP: data.isNGP,
      gameMode: data.gameMode,
      plane,
      biomeData: data.biomeData,
      sourceBiomeData: data.sourceBiomeData,
      tileLayers: data.tileLayers.map(serializeTileLayer),
    };
  }
  const metadata = serializeGenerationForBake(generation);
  if (!metadata) throw new Error("Generation metadata could not be serialized");
  (globalThis as any).OpenSeadragon = (await import("openseadragon")).default;
  const { prepareDecorationExport, prepareTerrainSceneData } =
    await import("./telescope-osd-bridge");
  const sceneData = await prepareTerrainSceneData(generation);
  const captured = Object.values(generation.pixelScenesByPW).flat();
  const placements = basins && mode === "regular" ? basinPlacements(captured) : undefined;
  const entrances = placements?.size && backend === "cpu"
    ? await prepareEntrances(terrain, sceneData, placements) : undefined;
  // Captured rooms are missing from the worker's scene catalogue. Retain only
  // verified static cells along their top edge for the material pass.
  let powderRoofs: (Uint8Array | undefined)[] | undefined;
  if (powders) {
    const { templeRoofs } = await import('../liquids/simulation/temple-roofs');
    const { ensurePixelSceneData } = await import('./scene-inputs');
    const roof = templeRoofs({ seed, scenes: [], captured,
      loadScene: key => ensurePixelSceneData(key, { art: false }) });
    powderRoofs = await Promise.all((sceneData.staticMasks ?? []).map(roof));
  }
  // Scenes now paint within terrain tiles so force-air can erase cells. Only
  // POI marker sprites remain in the independent source-over decoration pass.
  const decor = await prepareDecorationExport(generation, false);
  if (!decor?.cells.length)
    throw new Error("Required pixel-scene/POI decoration export is empty");
  // The revision describes newly exported decoration pixels, not merely POIs.
  metadata.mimicSpritesVersion = decor.mimicSpritesVersion;
  metadata.physicsSpritesVersion = decor.physicsSpritesVersion;
  metadata.templeShelvesBaked = decor.templeShelvesBaked;
  metadata.templeCardsSettled = decor.templeCardsSettled;
  metadata.wandPositionVersion = decor.wandPositionVersion;
  metadata.templeObjectVersion = decor.templeObjectVersion;
  metadata.creatureSpritesVersion = CREATURE_SPRITES_VERSION;
  metadata.lukkiPoses = decor.lukkiPoses;
  metadata.spellLandings = decor.spellLandings;
  metadata.templeCrystalVersion = TEMPLE_CRYSTAL_VERSION;
  return {
    seed,
    version: TERRAIN_VERSION,
    powders,
    powderRoofs,
    basins: placements ? prepareBasins(placements) : undefined,
    entrances,
    planes,
    sceneData,
    metadata,
    decor,
    width: generation.worldSize * 512,
    worldTop: WORLD_TOP - WORLD_HEIGHT,
    height: WORLD_HEIGHT * 3,
  };
}

export async function openBakeRenderer(snapshot: any, backend: "cpu" | "gpu" = "cpu") {
  setFullPixelTerrainForBake(true);
  const { getDataZip } = await import("../data-archive");
  await getDataZip();
  if (backend === "gpu") {
    const { openGpuBakeRenderer } = await import("./gpu-bake-renderer");
    return openGpuBakeRenderer(snapshot);
  }
  const { createCpuTerrain } = await import("./cpu-terrain-core");
  const entrances: EntrancePixels[] = snapshot.basins?.version === BASIN_VERSION ? snapshot.entrances ?? [] : [];
  const mainScenes = entrances.length ? {
    ...snapshot.sceneData,
    staticMasks: [...(snapshot.sceneData.staticMasks ?? []), ...entrances.map(image => image.mask)],
  } : snapshot.sceneData;
  // Import from this native entrypoint only. The browser CPU fallback also
  // uses createCpuTerrain and must not acquire any bake-only dependencies.
  const powders = snapshot.powders === true ? {
    build: (await import('./cpu-baked-powders')).bakedPowders,
    roofs: snapshot.powderRoofs ?? [],
  } : undefined;
  const renderers = new Map<
    number,
    Awaited<ReturnType<typeof createCpuTerrain>>
  >();
  for (const p of [0, -1, 1]) {
    const data = snapshot.planes[String(p)];
    renderers.set(
      p,
      await createCpuTerrain({
        ...data,
        sceneData: p === 0 ? mainScenes : snapshot.sceneData,
        tileLayers: data.tileLayers.map(restoreTileLayer),
      }, p === 0 ? powders : undefined),
    );
  }
  return {
    prepareTile: renderers.get(0)?.prepareTile,
    render(x: number, y: number, width: number, height: number, mask?: Uint8Array) {
      if (mask && mask.length !== width * height) throw new Error("Invalid bake liquid mask dimensions");
      mask?.fill(0);
      const pixels = new Uint8ClampedArray(width * height * 4);
      for (const [plane, renderer] of renderers) {
        const top = Math.max(y, WORLD_TOP + plane * WORLD_HEIGHT);
        const bottom = Math.min(
          y + height,
          WORLD_TOP + (plane + 1) * WORLD_HEIGHT,
        );
        if (top >= bottom || !renderer.contains(x, top, width, bottom - top))
          continue;
        const from = top - y,
          to = bottom - y;
        renderer.renderRows(x, y, width, from, to, pixels);
        renderer.finish(
          pixels.subarray(from * width * 4, to * width * 4),
          x,
          top,
          width,
          to - from,
          mask?.subarray(from * width, to * width),
        );
      }
      for (const image of entrances) paintEntrance(image, pixels, x, y, width, height, mask);
      return pixels;
    },
  };
}

export async function exportBakeDecoration(cx: number, cy: number) {
  const { exportDecorationCell } = await import("./telescope-osd-bridge");
  return exportDecorationCell(cx, cy);
}
