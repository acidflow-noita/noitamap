import { workerSceneCorners } from './build_scripts/vite-scene-corners.ts';
import { codeCacheKey, deliveryPlugin, mapPreloads } from "./build_scripts/vite-delivery.ts";
import { guessrAssetsPlugin } from "./build_scripts/vite-guessr-assets.ts";
import { localeAssetsPlugin } from "./build_scripts/vite-locales.ts";
import { packedTerrainTexturesPlugin } from "./build_scripts/vite-terrain-textures.ts";
import { skyStripsPlugin } from "./build_scripts/vite-sky-strips.ts";
import { landmarkPlugin } from './build_scripts/vite-ng-plus-landmarks.ts';
import { terrainShaderBitsPlugin } from "./build_scripts/vite-terrain-shaders.ts";
import { defineConfig, withFilter, type Plugin } from "vite";
import { telescopeInputsPlugin } from "./build_scripts/vite-telescope-inputs.ts";
import { telescopeBrowserFilter, telescopeBrowserPlugin } from "./build_scripts/vite-telescope-browser.ts";
import { createSceneInputs, telescopeScenesPlugin } from "./build_scripts/vite-telescope-scenes.ts";
import { createRuntimeAssetInputs, dataArchivesPlugin } from "./build_scripts/vite-data-archives.ts";
import { atlasChunksPlugin } from "./build_scripts/vite-atlas-chunks.ts";
import { resolveLocalPro } from "./build_scripts/local-pro.ts";
import { ignoreTaskScratch } from "./build_scripts/vite-watch.ts";
import { resolve } from "node:path";
import { workerChunks } from "./build_scripts/vite-worker-chunks.ts";

import fs from "node:fs";

const localPro = resolveLocalPro(import.meta.dirname);

// Public interactive generation uses the approximate fork and existing build
// override. Only native baking/renderer diagnostics explicitly select the full
// render-perf fork via load-telescope.ts, with matching workers/material data.
// There is no public live full-pixel toggle or saved preference.
const TELESCOPE_DEFAULT = "lib/noita-telescope";
const TELESCOPE_REQUESTED = process.env.NOITAMAP_TELESCOPE || TELESCOPE_DEFAULT;
let TELESCOPE_DIR = TELESCOPE_REQUESTED;
if (!fs.existsSync(resolve(import.meta.dirname, TELESCOPE_DIR, "js"))) {
  // A missing OPT-IN fork must never take the build (and therefore the daily bake)
  // down: fall back to the default, which git submodule update always provides.
  if (TELESCOPE_DIR !== TELESCOPE_DEFAULT && fs.existsSync(resolve(import.meta.dirname, TELESCOPE_DEFAULT, "js"))) {
    console.warn(
      `[vite] telescope fork "${TELESCOPE_DIR}" not checked out — falling back to ${TELESCOPE_DEFAULT}. ` +
        `Run: git submodule update --init --recursive`,
    );
    TELESCOPE_DIR = TELESCOPE_DEFAULT;
  } else {
    throw new Error(
      `Telescope fork not found at ${resolve(import.meta.dirname, TELESCOPE_DIR, "js")}. ` +
        `Run \`git submodule update --init --recursive\`.`,
    );
  }
}
const TELESCOPE_JS = resolve(import.meta.dirname, TELESCOPE_DIR, "js");
console.log(`[vite] telescope fork: ${TELESCOPE_DIR}`);

// The page and nested worker builds consume the same immutable inputs. Share
// preparation within one build; each root/watch build invalidates these caches.
const runtimeAssetInputs = createRuntimeAssetInputs(import.meta.dirname);
const sceneInputs = createSceneInputs(import.meta.dirname, runtimeAssetInputs);
const telescopeDirectories = [TELESCOPE_JS, resolve(import.meta.dirname, "lib/noita-telescope-vm/js")];
const generatorInputsPlugin = () => telescopeInputsPlugin(import.meta.dirname, telescopeDirectories, runtimeAssetInputs);
const browserTelescopePlugin = () => withFilter(
  telescopeBrowserPlugin(telescopeDirectories),
  { transform: { id: telescopeBrowserFilter } },
);
const terrainBitsPlugin = () => withFilter(
  terrainShaderBitsPlugin(resolve(import.meta.dirname, "lib/noita-telescope-vm/js")),
  { transform: { id: /\/(?:gl\/shaders|engine_resolve\/(?:topo0_resolve|material_field|engine_data|edge_data))\.js$/ } },
);

const shimTelescopePlugin = {
  name: "shim-telescope-app",
  enforce: "pre" as const,
  resolveId(id: string, importer?: string) {
    // Intercept any import of app.js or zip_extraction.js originating from within the telescope library
    // to prevent side-effects (init()) and redundant/broken zip terminal logic.
    const isTelescopeImport = importer && (importer.includes("noita-telescope") || importer.includes("telescope"));

    if (isTelescopeImport || id.includes("noita-telescope/")) {
      if (id.endsWith("app.js") || id.includes("/app.js")) {
        return resolve(import.meta.dirname, "src/telescope/telescope-app-shim.js");
      }
      if (id.endsWith("zip_extraction.js") || id.includes("/zip_extraction.js")) {
        return resolve(import.meta.dirname, "src/telescope/zip-extraction-shim.ts");
      }
    }
  },
};

export default defineConfig({
  worker: {
    format: "es",
    plugins: () => [
      workerChunks(import.meta.dirname), codeCacheKey(), shimTelescopePlugin, dataArchivesPlugin(import.meta.dirname, runtimeAssetInputs),
      telescopeScenesPlugin(import.meta.dirname, sceneInputs), generatorInputsPlugin(), workerSceneCorners(import.meta.dirname), browserTelescopePlugin(),
      terrainBitsPlugin(), packedTerrainTexturesPlugin(import.meta.dirname), atlasChunksPlugin(import.meta.dirname),
      skyStripsPlugin(import.meta.dirname),
      landmarkPlugin(import.meta.dirname, runtimeAssetInputs),
    ],
  },
  server: {
    watch: {
      ignored: ignoreTaskScratch(import.meta.dirname, localPro.root),
    },
    fs: {
      allow: [".."],
    },
  },
  plugins: [
    guessrAssetsPlugin(import.meta.dirname),
    deliveryPlugin(),
    localeAssetsPlugin(import.meta.dirname),
    dataArchivesPlugin(import.meta.dirname, runtimeAssetInputs),
    telescopeScenesPlugin(import.meta.dirname, sceneInputs),
    {
      // Native bakers/test harnesses supply their own manualChunks policy.
      // Do not let the client's new grouping override that explicit choice.
      name: "respect-caller-chunking",
      config(config) {
        for (const options of [config.build?.rollupOptions, config.build?.rolldownOptions]) {
          const input = options?.input;
          const entries = typeof input === 'string' ? [input] : Array.isArray(input) ? input : Object.values(input ?? {});
          // The native map baker and GLES fixtures load modules in Node.
          // A browser preload link requires a real document and DOM head.
          if (config.build && entries.length && entries.every(entry => !entry.endsWith('.html')))
            config.build.modulePreload = false;
          const outputs = options?.output;
          for (const output of Array.isArray(outputs) ? outputs : outputs ? [outputs] : []) {
            if (output.manualChunks) delete output.codeSplitting;
          }
        }
      },
    },
    codeCacheKey(), generatorInputsPlugin(), browserTelescopePlugin(), terrainBitsPlugin(),
    packedTerrainTexturesPlugin(import.meta.dirname),
    skyStripsPlugin(import.meta.dirname),
    landmarkPlugin(import.meta.dirname, runtimeAssetInputs),
    atlasChunksPlugin(import.meta.dirname),
    {
      name: "og-meta-rewrite",
      transformIndexHtml(html) {
        const domain = process.env.SITE_DOMAIN || "noitamap.com";
        const siteUrl = `https://${domain}/`;
        const ogImageFile = domain.includes("dev.") ? "noitamap-dev-opengraph.png" : "noitamap-opengraph.png";
        const ogImage = `https://${domain}/assets/${ogImageFile}`;

        return html
          .replace(/content="https:\/\/map\.runfast\.stream\/"/g, `content="${siteUrl}"`)
          .replace(/content="https:\/\/map\.runfast\.stream\/assets\/noitamap-opengraph\.png"/g, `content="${ogImage}"`)
          .replace(/content="map\.runfast\.stream"/g, `content="${domain}"`);
      },
    },
    shimTelescopePlugin,
    {
      name: "local-completed-bake",
      configureServer(server) {
        const root = process.env.NOITAMAP_LOCAL_BAKE;
        if (!root) return;
        server.middlewares.use("/__local-bake", (req, res) => {
          const path = (req.url || "").split("?")[0];
          if (!/^\/(left|middle|right)\/(manifest\.json|generation\.json|map\.dzi|map_files\/\d+\/\d+_\d+\.webp)$/.test(path)) {
            res.statusCode = 404; res.end(); return;
          }
          const file = resolve(root, '.' + path);
          const stream = fs.createReadStream(file);
          stream.on("error", () => { if (!res.headersSent) res.statusCode = 404; res.end(); });
          res.setHeader("Content-Type", path.endsWith(".webp") ? "image/webp" : "application/json");
          res.setHeader("Cache-Control", path.endsWith(".webp") ? "public, max-age=3600" : "no-store");
          stream.pipe(res);
        });
      },
    },
    {
      // Development-only, same-origin error capture. No browser automation and
      // no production telemetry: lets us inspect the user's actual GL failure.
      name: "terrain-local-diagnostics",
      configureServer(server) {
        const reports: unknown[] = [];
        server.middlewares.use("/__terrain-diagnostics", (req, res) => {
          res.setHeader("Cache-Control", "no-store");
          if (req.method === "GET") {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(reports));
            return;
          }
          if (req.method !== "POST") { res.statusCode = 405; res.end(); return; }
          let body = "";
          req.on("data", chunk => {
            body += chunk;
            if (body.length > 65536) req.destroy();
          });
          req.on("end", () => {
            try {
              const report = { received: new Date().toISOString(), ...JSON.parse(body) };
              reports.push(report);
              if (reports.length > 30) reports.shift();
              if (report.event === "error") console.error("[Browser terrain failure]", report);
              res.statusCode = 204; res.end();
            } catch { res.statusCode = 400; res.end(); }
          });
        });
      },
    },
  ],
  resolve: {
    alias: {
      // Telescope submodule — always available (free feature)
      "noita-telescope": TELESCOPE_JS,
      "noita-telescope-full-pixels": resolve(import.meta.dirname, "lib/noita-telescope-vm/js"),
      // Shim telescope's app.js to remove the app.init() side-effect that crashes library usage.
      // We alias both the module name and the absolute path used by relative imports inside the submodule.
      "noita-telescope/app.js": resolve(import.meta.dirname, "src/telescope/telescope-app-shim.js"),
      [resolve(TELESCOPE_JS, "app.js")]: resolve(import.meta.dirname, "src/telescope/telescope-app-shim.js"),
      // Shim telescope's zip_extraction.js (imports from CDN that Vite can't bundle).
      // Our shim directly reads from our zip archives.
      "noita-telescope/zip_extraction.js": resolve(import.meta.dirname, "src/telescope/zip-extraction-shim.ts"),
      [resolve(TELESCOPE_JS, "zip_extraction.js")]: resolve(
        import.meta.dirname,
        "src/telescope/zip-extraction-shim.ts",
      ),
      // Redirect CDN imports used by telescope to local npm packages so they get bundled.
      "https://cdn.jsdelivr.net/npm/upng-js@2.1.0/+esm": "upng-js",
      ...localPro.aliases,
    },
  },
  build: {
    outDir: "dist",
    assetsDir: "build",
    emptyOutDir: true, // Always start clean — no stale hashed files
    sourcemap: false,
    minify: "oxc",
    // Flatten the viewer and toolbar request waterfalls. The generation forks
    // must still be loaded only after Telescope installs its interceptors.
    modulePreload: {
      polyfill: false,
      resolveDependencies: mapPreloads,
    },

    rollupOptions: {
      input: {
        "map-entry": resolve(import.meta.dirname, "index.html"),
        guessr: resolve(import.meta.dirname, "guess/index.html"),
      },
      output: {
        // Stylesheets are emitted assets, outside the JavaScript hash hook.
        // Move only those files off the old uncompressed cache keys.
        assetFileNames: asset => asset.names.some(name => name.endsWith('.css'))
          ? 'build/[name]-[hash:10][extname]' : 'build/[name]-[hash][extname]',
        // Explicit priorities prevent a recursive "main" or telescope group
        // from swallowing vendor code, engine tables and the lazy sprite atlas.
        codeSplitting: {
          includeDependenciesRecursively: true,
          groups: [
            // The viewer, route and manifest validation can run while menu code is in flight.
            { name: "map-viewer", test: /\/src\/(?:app_osd|opening-workers|initial-daily|renderer_settings|util|data_sources\/url)\.ts$/, priority: 155 },
            { name: "tab-coordinator", test: /\/src\/tab-coordinator\.ts$/, priority: 180 },
            // Both pages use the timeout and pixel draw settings without starting a map viewer.
            { name: "startup", test: /\/src\/startup\.ts$/, priority: 170 },
            { name: "i18n", test: /\/src\/(?:i18n\.ts|locales\/en\/translation\.json)$/, priority: 45 },
            { name: "module-preload", test: /vite\/preload-helper\.js$/, priority: 200 },
            // Portal markers use the same small PRNG as Telescope on baked maps.
            { name: "nolla-prng", test: /\/lib\/noita-telescope\/js\/nolla_prng\.js$/, priority: 145 },
            { name: "creature-data", test: /\/src\/data\/creature-data\.ts$/, priority: 150 },
            { name: "terrain-assets", test: /\/lib\/noita-telescope-vm\/data\/.*\?url/, priority: 200 },
            { name: "telescope-inputs", test: /virtual:noitamap-telescope-(?:templates|table\/)|\/src\/telescope\/template-inputs\.ts$/, priority: 145 },
            { name: "telescope-data-tables", test: /\/lib\/noita-telescope-vm\/js\/.*(?:enemy_config|engine_data|bitmap_caves|simplex_noise)\.js$/, priority: 140 },
            { name: "telescope-runtime", test: /\/src\/(?:data-archive|telescope\/(?:telescope-(?:data-bridge|dom-shim|app-shim|assets|asset-paths)|zip-extraction-shim|png-decode|full-pixel-data|worker-spawns|world-kernel|projected-members))\.[jt]s$/, priority: 150 },
            { name: "telescope-full-pixels", test: /\/lib\/noita-telescope-vm\/js\/|\/src\/telescope\/full-pixel-telescope-exports\.ts$/, priority: 80 },
            { name: "telescope-lib", test: (id) => id.startsWith(TELESCOPE_JS + "/") || id.endsWith("/src/telescope/telescope-exports.ts"), priority: 70 },
            { name: "vendor-png", test: /\/node_modules\/(?:fast-png|fflate|iobuffer|pngjs|upng-js|pako)\//, priority: 190 },
            { name: "vendor-osd", test: /\/node_modules\/openseadragon\//, priority: 190 },
            { name: "vendor-pixi", test: /\/node_modules\/pixi\.js\//, priority: 190 },
            // Guessr's Bootstrap 6 must not be pulled into the main map's v5 vendor bundle.
            { name: "bootstrap-ui", test: /\/node_modules\/(?:bootstrap|@floating-ui|vanilla-calendar-pro)\//, priority: 195 },
            { name: "vendor", test: /\/node_modules\//, priority: 160 },
            // Viewer scheduling/continuity is shared with lazy terrain layers.
            // Keep it separate without making controller installation async.
            { name: "map-rendering", test: /\/src\/osd-(?:pixel-rendering|tile-continuity|terrain-admission)\.ts$/, priority: 170 },
            // Combine the small static imports already needed by each opening
            // path. The initial viewer, explicit live route and full UI remain
            // separate. In particular, avoid preloading both Telescope forks.
            { name: "ui-common", test: /\/src\/(?:bootstrap-combobox|bootstrap|poll-contract|shared-ui-translations|language-selector-core|guessr-availability|release-notes)\.ts$/, priority: 132, includeDependenciesRecursively: false },
            { name: "marker-ui", test: /\/src\/telescope\/(?:poi-biome|poi-inventory|poi-containers|entity-canonical|poi-mimics|static-terrain-mask|viewport-art|edge-patch-cache)\.ts$/, priority: 140, includeDependenciesRecursively: false },
            { name: "viewport-layers", test: /\/src\/telescope\/(?:terrain-viewport-compositor|gpu-viewport-compositor|instant-terrain-clip|terrain-gpu-ready)\.ts$/, priority: 138, includeDependenciesRecursively: false },
            // A baked Daily can draw missing shop shelves without loading
            // the material grids and their full world-generation tables.
            { name: "scene-details", test: /\/src\/telescope\/(?:scene-material-edges|scene-material-grid|mountain-terrain-ownership)\.ts$/, priority: 137, includeDependenciesRecursively: false },
            // Open the seed cache while the UI downloads. Keep the static
            // dependency trees together, below the separate Telescope forks,
            // so their loaders still install the shims before evaluation.
            { name: "initial-generation", test: /\/src\/initial-generation\.ts$/, priority: 66 },
            { name: "dynamic-map", test: /\/src\/dynamic-map\.ts$/, priority: 29 },
            { name: "map-navigation", test: /\/src\/telescope\/(?:generated-view-cache|instant-terrain-cache|instant-terrain-viewport|instant-terrain-backend|paint-order|navigation-sprites|terrain-display|cpu-terrain-client|terrain-work-queue|prepared-world-cache|terrain-planes|terrain-png-encoder)\.ts$/, priority: 53 },
            { name: "map-data-ui", test: /\/src\/data\/(?:items|structures|biomes|orb_areas|spatial_awareness|hidden_messages|spawn-biome-names|map_definitions|perk-wiki|biome-names|spritesheet-revision|spells|biome_boundries_py\.tailwind)\.json$/, priority: 43 },
            { debugName: "map-data", name: (id) => "map-data-" + id.split("/").pop()!.replace(/\.json$/, ""), test: /\/src\/data\/[^/]+\.json$/, priority: 40 },
          ],
        },
      },
    },
  },

  assetsInclude: ["**/*.wasm"],

  define: {
    "process.env.NODE_ENV": '"production"',
    // DEV alone does not imply that the private sibling repository is present.
    __LOCAL_PRO_AVAILABLE__: JSON.stringify(localPro.available),
  },
});
