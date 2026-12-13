import { snapshotWorkerScenes } from "../../src/telescope/worker-scenes";
import { installTelescopeShim } from "../../src/telescope/telescope-dom-shim";
import { installFetchInterceptor } from "../../src/telescope/telescope-data-bridge";
import { setFullPixelTerrainForBake } from "../../src/renderer_settings";

/** Generate real worker inputs from shipped PNGs/archives, not mocked POIs. */
export async function generateFixture(
  fullPixels: boolean,
  seed: number,
  includeTerrain = false,
  { gameMode = "normal", ngPlus = 0 } = {},
) {
  setFullPixelTerrainForBake(fullPixels);
  installTelescopeShim();
  installFetchInterceptor(fullPixels);
  const { biome, tiles, config, png, scanner, settings, scenes, unlocks } =
    fullPixels
      ? await import("./full-pixel-generation-exports")
      : await import("./legacy-generation-exports");
  unlocks.setUnlocks(Object.keys(unlocks.UNLOCKABLES));
  settings.updateSettings({
    gameMode,
    clearSpawnPixels: true,
    recolorMaterials: true,
    enableEdgeNoise: true,
    fixHolyMountainEdgeNoise: true,
    enableStaticPixelScenes: "all",
    skipCosmeticScenes: false,
    excludeTaikasauva: false,
    excludeEdgeCases: false,
    showEnemies: true,
  });
  const name = ngPlus > 0 ? "biome_map_newgame_plus" : gameMode === "nightmare" ? "biome_map_nightmare" : "biome_map";
  const base = await png.loadPNG(`./data/biome_maps/${name}.png`);
  for (let i = 0; i < base.data.length; i += 4) {
    if (
      base.data[i] === 0 &&
      base.data[i + 1] === 0 &&
      base.data[i + 2] === 0x40
    )
      base.data[i + 2] = 0x42;
  }
  for (const entry of Object.values(config.GENERATOR_CONFIG) as any[]) {
    entry.enabled = true;
    if (entry.wangFile && !entry.wangData)
      entry.wangData = await png.loadPNG(entry.wangFile);
  }
  await scenes.loadPixelSceneData();
  const { width: w, height: h } = base;
  const biomeData = biome.generateBiomeData(seed, ngPlus, gameMode, base.data, w, h);
  for (let i = 0; i < biomeData.pixels.length; i++)
    biomeData.pixels[i] = (biomeData.pixels[i] | 0xff000000) >>> 0;
  const layers = await tiles.generateBiomeTiles(
    biomeData.pixels,
    w,
    h,
    config.GENERATOR_CONFIG,
    seed,
    ngPlus,
    0,
    gameMode,
  );
  const tileSpawns = scanner.prescanSpawnFunctions(layers, ngPlus > 0, gameMode);
  return {
    ...(includeTerrain
      ? { tileLayers: layers, generatorConfig: config.GENERATOR_CONFIG }
      : {}),
    biomeData,
    tileSpawns,
    seed,
    ngPlus,
    gameMode,
    fullPixels,
    workerScenes: snapshotWorkerScenes(scenes, fullPixels),
    perks: {},
    skipCosmeticScenes: false,
    unlocks: null,
    dailySeed: false,
  };
}
