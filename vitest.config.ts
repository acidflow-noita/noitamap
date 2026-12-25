import { telescopeScenesPlugin } from "./build_scripts/vite-telescope-scenes";
import { localeAssetsPlugin } from "./build_scripts/vite-locales.ts";
import { packedTerrainTexturesPlugin } from "./build_scripts/vite-terrain-textures.ts";
import { atlasChunksPlugin } from "./build_scripts/vite-atlas-chunks.ts";
import { landmarkPlugin } from './build_scripts/vite-ng-plus-landmarks.ts';
import { createRuntimeAssetInputs, dataArchivesPlugin } from './build_scripts/vite-data-archives.ts';
import { configDefaults, defineConfig, type Plugin } from "vitest/config";
import { resolve } from "node:path";
import { resolveLocalPro } from "./build_scripts/local-pro";

const runtimeAssetInputs = createRuntimeAssetInputs(import.meta.dirname);

export default defineConfig({
  // Vitest bundles Vite 7 while production uses Vite 8. Both expose these asset hooks.
  plugins: [
    telescopeScenesPlugin(import.meta.dirname) as unknown as Plugin,
    localeAssetsPlugin(import.meta.dirname), atlasChunksPlugin(import.meta.dirname),
    packedTerrainTexturesPlugin(import.meta.dirname),
    dataArchivesPlugin(import.meta.dirname, runtimeAssetInputs) as unknown as Plugin,
    landmarkPlugin(import.meta.dirname, runtimeAssetInputs) as unknown as Plugin,
  ],
  resolve: { alias: {
    ...resolveLocalPro(import.meta.dirname).aliases,
    "noita-telescope-full-pixels": resolve(import.meta.dirname, "lib/noita-telescope-vm/js"),
    "noita-telescope": resolve(import.meta.dirname, "lib/noita-telescope/js"),
  } },
  server: {
    fs: { allow: [".."] },
  },
  test: {
    globals: true,
    // Nested checkouts/submodules own their test runners (Telescope uses node:test, not Vitest).
    exclude: [...configDefaults.exclude, "task/**", "lib/**"],
  },
});
