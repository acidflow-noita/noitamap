import { generatorBoundary } from './build_scripts/vite-generator-boundary.ts';
import { codeCacheKey, deliveryPlugin, mapPreloads } from "./build_scripts/vite-delivery.ts";
import { guessrAssetsPlugin } from "./build_scripts/vite-guessr-assets.ts";
import { localeAssetsPlugin } from "./build_scripts/vite-locales.ts";
import { packedTerrainTexturesPlugin } from "./build_scripts/vite-terrain-textures.ts";
import { skyStripsPlugin } from "./build_scripts/vite-sky-strips.ts";
import { landmarkPlugin } from './build_scripts/vite-ng-plus-landmarks.ts';
import { terrainShaderBitsPlugin, terrainModuleFilter } from "./build_scripts/vite-terrain-shaders.ts";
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
import { mapInputsPlugin } from "./build_scripts/vite-map-inputs.ts";

import fs from "node:fs";

const localPro = resolveLocalPro(import.meta.dirname);

// Standard editions use project-owned runtime code. The pinned inputs
// still supply tables, art and shaders, and can act as a test oracle.
// Explicit custom forks retain the compatibility transforms.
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
const reviewed = TELESCOPE_JS === resolve(import.meta.dirname, TELESCOPE_DEFAULT, 'js') ||
  TELESCOPE_JS === resolve(import.meta.dirname, 'lib/noita-telescope-vm/js');
const generatorInputsPlugin = () => telescopeInputsPlugin(import.meta.dirname, telescopeDirectories, runtimeAssetInputs);
const browserTelescopePlugin = () => withFilter(
  telescopeBrowserPlugin(telescopeDirectories),
  { transform: { id: telescopeBrowserFilter } },
);
const terrainBitsPlugin = () => withFilter(
  terrainShaderBitsPlugin(resolve(import.meta.dirname, "lib/noita-telescope-vm/js")),
  { transform: { id: terrainModuleFilter } },
);

const worldArchivePlugin = {
  name: "world-archive",
  enforce: "pre" as const,
  resolveId(id: string, importer?: string) {
    const source = importer?.replaceAll("\\", "/") ?? "";
    if (/\/noita-telescope(?:-vm)?\/js\//.test(source) || /noita-telescope(?:-full-pixels)?\//.test(id)) {
      if (/(?:^|\/)app\.js(?:\?|$)/.test(id)) {
        throw new Error("Standalone UI imported by the world generator: " + source);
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
      workerChunks(import.meta.dirname), codeCacheKey(), worldArchivePlugin, dataArchivesPlugin(import.meta.dirname, runtimeAssetInputs),
      mapInputsPlugin(),
      telescopeScenesPlugin(import.meta.dirname, sceneInputs), generatorInputsPlugin(),
      reviewed ? generatorBoundary(true) : browserTelescopePlugin(),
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
      allow: [import.meta.dirname, ...(localPro.root ? [localPro.root] : [])],
      deny: [
        "**/.env*", "**/*.{crt,pem,key,jwk}", "**/.git/**", "**/.dev.vars*",
        "**/.wrangler/**", "**/*-secrets.json", "**/task/{security,performance,guessr}/**",
      ],
    },
  },
  plugins: [
    guessrAssetsPlugin(import.meta.dirname),
    deliveryPlugin(),
    mapInputsPlugin(),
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
    codeCacheKey(), generatorInputsPlugin(), reviewed && generatorBoundary(false),
    // Non-HTML test and baker entries can still exercise the isolated reference.
    browserTelescopePlugin(), terrainBitsPlugin(),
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
    worldArchivePlugin,
    {
      name: "local-completed-bake",
      configureServer(server) {
        const root = process.env.NOITAMAP_LOCAL_BAKE;
        if (!root) return;
        server.middlewares.use("/__local-bake", (req, res) => {
          const path = (req.url || "").split("?")[0];
          if (!/^\/(left|middle|right)\/(manifest\.json|generation\.json|liquid-mask\.bin|map\.dzi|map_files\/\d+\/\d+_\d+\.webp)$/.test(path)) {
            res.statusCode = 404; res.end(); return;
          }
          const file = resolve(root, '.' + path);
          const stream = fs.createReadStream(file);
          stream.on("error", () => { if (!res.headersSent) res.statusCode = 404; res.end(); });
          res.setHeader("Content-Type", path.endsWith(".webp") ? "image/webp"
            : path.endsWith(".bin") ? "application/octet-stream" : "application/json");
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
      // Legacy import names are resolved to owned generation modules before bundling.
      "noita-telescope": TELESCOPE_JS,
      "noita-telescope-full-pixels": resolve(import.meta.dirname, "lib/noita-telescope-vm/js"),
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
    // Keep generator and renderer code deferred until requested by the map.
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
            { name: "startup", test: /\/src\/(?:startup|pixel-map-options)\.ts$/, priority: 171 },
            // Group just the initial quiz imports. The optional routes and
            // export/sky assets still load only when requested.
            { name: "quiz", test: /\/src\/guessr\/(?:lobby|image-game|stream-ui|map-board|daily-share-data)\.ts$/, priority: 10 },
            { name: "i18n", test: /\/src\/(?:i18n\.ts|locales\/en\/translation\.json)$/, priority: 45 },
            { name: "module-preload", test: /vite\/preload-helper\.js$/, priority: 200 },
            // World layout, equipment, portals and scanners share one PRNG per realm.
            { name: "nolla-prng", test: /\/src\/worldgen\/nolla\.ts$/, priority: 145 },
            { name: "creature-data", test: /\/src\/data\/creature-data\.ts$/, priority: 150 },
            { name: "terrain-assets", test: /\/lib\/noita-telescope-vm\/data\/.*\?url/, priority: 200 },
            { name: "telescope-inputs", test: /virtual:noitamap-telescope-(?:templates|table\/)|\/src\/telescope\/template-inputs\.ts$|\/src\/worldgen\/catalog\/(?:scene-lists\.js|(?:biome-rows|biomes)\.ts)$|\/src\/worldgen\/(?:png|scenes\/(?:keys|archive|tint)|tile-colors|tile-overlays|generation-utils|generation-settings|edge-noise|biome-flags|biome-lookup|materials\/lookup|encounters\/(?:enemies|markers))\.ts$/, priority: 145 },
            { name: "telescope-data-tables", test: /virtual:noitamap-terrain\/engine-tables\.js$|\/src\/worldgen\/terrain\/(?:bitmap-caves|simplex)\.ts$/, priority: 140 },
            { name: "telescope-runtime", test: /\/src\/(?:data-archive|worldgen\/(?:terrain-assets|biome-layout|edge-permutation)|telescope\/(?:telescope-(?:assets|asset-paths)|zip-extraction-shim|png-decode|full-pixel-data|worker-spawns|world-kernel|projected-members|pixel-scene-spawns|telescope-canvas-pixels))\.[jt]s$/, priority: 150 },
            { name: "starting-equipment", test: /\/src\/telescope\/starting-equipment\/(?:loadout|potion|rng)\.js$/, priority: 144, includeDependenciesRecursively: false },
            { name: "scan-core", test: /\/src\/worldgen\/encounters\/(?:perk-table|perks)\.ts$|\/src\/worldgen\/wands\/(?:groups|actions|guns|generate|potions|potion-materials)\.ts$|\/src\/worldgen\/(?:scenes\/selection|spawn-grid|spawn-scanner|tile-layout|static-placements|static-scenes|static-items|spawn-callbacks|enemy-callbacks|room-placements|chest-placements)\.ts$|\/src\/worldgen\/wands\/(?:tables|spells|altars)\.js$|\/src\/telescope\/(?:spawn-projection|wang-region|wang-layout|enemy-placement|wang-scan|spawn-lookups|enemy-tables|scene-corners)\.ts$/, priority: 143, includeDependenciesRecursively: false },
            // Group by entry graph. Rendering owns shared inputs, and the
            // local scanner is loaded only when the page actually needs it.
            // Keep the standalone shader link independent of the atlas, tables and room painter.
            { name: "terrain-shader-prewarm", test: /\/src\/telescope\/terrain-shader-prewarm\.ts$/, priority: 139 },
            { name: "full-art", test: /\/src\/worldgen\/full-art\.ts$/, priority: 90 },
            { name: "classic-art", test: /\/src\/worldgen\/classic-art\.ts$/, priority: 88 },
            { name: "full-scanner", test: /\/src\/worldgen\/full-scanner\.ts$/, priority: 80 },
            { name: "classic-scanner", test: /\/src\/worldgen\/classic-scanner\.ts$/, priority: 70 },
            { name: "world-png", test: /\/src\/worldgen\/png-reader\.ts$|\/node_modules\/(?:upng-js|pako)\//, priority: 191 },
            { name: "vendor-png", test: /\/node_modules\/(?:fast-png|fflate|iobuffer|pngjs)\//, priority: 190 },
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
            { name: "ui-common", test: /\/src\/(?:bootstrap-combobox|bootstrap|poll-contract|shared-ui-translations|language-selector-core|guessr-availability|release-notes)\.ts$|\/public\/css\/language-selector\.css$/, priority: 132, includeDependenciesRecursively: false },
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
