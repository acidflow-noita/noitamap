import { telescopeScenesPlugin } from "./build_scripts/vite-telescope-scenes";
import { localeAssetsPlugin } from "./build_scripts/vite-locales.ts";
import { packedTerrainTexturesPlugin } from "./build_scripts/vite-terrain-textures.ts";
import { atlasChunksPlugin } from "./build_scripts/vite-atlas-chunks.ts";
import { configDefaults, defineConfig, type Plugin } from "vitest/config";
import { resolveLocalPro } from "./build_scripts/local-pro";

export default defineConfig({
  // Vitest bundles Vite 7 while production uses Vite 8. Both expose these asset hooks.
  plugins: [telescopeScenesPlugin(import.meta.dirname) as unknown as Plugin, localeAssetsPlugin(import.meta.dirname), atlasChunksPlugin(import.meta.dirname), packedTerrainTexturesPlugin(import.meta.dirname)],
  resolve: { alias: resolveLocalPro(import.meta.dirname).aliases },
  server: {
    fs: { allow: [".."] },
  },
  test: {
    globals: true,
    // Nested checkouts/submodules own their test runners (Telescope uses node:test, not Vitest).
    exclude: [...configDefaults.exclude, "task/**", "lib/**"],
  },
});
