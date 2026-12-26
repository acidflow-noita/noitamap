// Only the seed-data generator, not the browser application's UI barrel.
// @ts-ignore
export * as biome from "noita-telescope/biome_generator.js";
export { generateClassicTiles as generateBiomeTiles } from "../../src/worldgen/tile-layout";
// @ts-ignore
export * as config from "noita-telescope/generator_config.js";
// @ts-ignore
export * as png from "noita-telescope/png_sanitizer.js";
export * as scanner from "../../src/worldgen/classic-placements";
// @ts-ignore
export * as settings from "noita-telescope/settings.js";
// @ts-ignore
export * as scenes from "noita-telescope/pixel_scene_generation.js";
// @ts-ignore
export * as unlocks from "noita-telescope/unlocks.js";
