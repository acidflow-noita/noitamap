import { telescopeInputsPlugin } from "./build_scripts/vite-telescope-inputs.ts";
import { telescopeScenesPlugin } from "./build_scripts/vite-telescope-scenes.ts";
import { localeAssetsPlugin } from "./build_scripts/vite-locales.ts";
import { packedTerrainTexturesPlugin } from "./build_scripts/vite-terrain-textures.ts";
import { atlasChunksPlugin } from "./build_scripts/vite-atlas-chunks.ts";
import { landmarkPlugin } from './build_scripts/vite-ng-plus-landmarks.ts';
import { createRuntimeAssetInputs, dataArchivesPlugin } from './build_scripts/vite-data-archives.ts';
import { configDefaults, defineConfig, type Plugin } from "vitest/config";
import { resolve } from "node:path";
import { resolveLocalPro } from "./build_scripts/local-pro.ts";

const runtimeAssetInputs = createRuntimeAssetInputs(import.meta.dirname);

export default defineConfig({
  plugins: [
    {
      name: 'portable-telescope-test-fixtures',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('/noita-telescope-vm/test/helpers/fixtures.mjs')) {
          const dir = "new URL('../fixtures/regression/', import.meta.url)";
          return "import { fileURLToPath } from 'node:url';\n" + code.replace(dir + '.pathname', 'fileURLToPath(' + dir + ')');
        }
      },
    },
    telescopeScenesPlugin(import.meta.dirname) as unknown as Plugin,
    // Serve the scene painter's real material tables and template palettes.
    // No fork directories here: tests import both pinned references directly.
    telescopeInputsPlugin(import.meta.dirname, [], runtimeAssetInputs) as unknown as Plugin,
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
    fs: { allow: [import.meta.dirname, resolveLocalPro(import.meta.dirname).root ?? import.meta.dirname] },
  },
  test: {
    globals: true,
    // jsdom supplies isolated stores. Node 26 exposes a conflicting global
    // even without a storage file, leaving localStorage undefined.
    execArgv: process.allowedNodeEnvironmentFlags.has('--no-experimental-webstorage') ? ['--no-experimental-webstorage'] : [],
    // Nested checkouts/submodules own their test runners (Telescope uses node:test, not Vitest).
    exclude: [...configDefaults.exclude, "task/**", "lib/**"],
  },
});
