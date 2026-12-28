import { createHash } from 'node:crypto';
import { basename, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';

// Assign the common placement helpers explicitly. Otherwise one scanner
// imports the other generator and also waits for its top-level awaits.
// Each edition's mutable wands/config.js?fork=... stays with its scanner.
const sharedPlacementModules = new RegExp([
  /\/src\/telescope\/(?:spawn-lookups|spawn-projection|wang-region|worker-spawns|wang-layout|wang-scan|enemy-placement|pixel-scene-spawns)\.[tj]s$/,
  /\/src\/worldgen\/(?:nolla|spawn-grid|spawn-scanner|tile-layout|static-placements|static-items|static-scenes)\.ts$/,
  /\/src\/worldgen\/(?:spawn-callbacks|enemy-callbacks|room-placements|chest-placements)\.ts$/,
  /\/src\/worldgen\/wands\/(?:tables|spells|altars)\.js$/,
  /\/src\/worldgen\/wands\/(?:groups|actions|guns|generate|potions|potion-materials)\.ts$/,
  /\/src\/worldgen\/encounters\/(?:enemies|markers|perk-table|perks)\.ts$/,
  /\/src\/worldgen\/(?:edge-noise|generation-settings|generation-utils|biome-lookup|biome-flags|tile-colors|tile-overlays)\.ts$/,
  /\/src\/worldgen\/scenes\/(?:archive|selection|keys|tint)\.ts$/,
  /\/src\/worldgen\/materials\/lookup\.ts$/,
  /\/src\/worldgen\/catalog\/scene-lists\.js$/,
  /virtual:noitamap-telescope-table\/default\/biome_flags\.json/,
].map(pattern => pattern.source).join('|'));

const plans = {
  'pw-worker': [
    // Put the two immutable input namespaces and their dynamic adapter in
    // one response. The layout worker can begin its page fetch immediately.
    ['templates-index', /virtual:noitamap-worker\/templates$|\/src\/(?:telescope\/(?:template-inputs|zip-extraction-shim)|worldgen\/(?:png|full-biomes|catalog\/(?:biomes|biome-rows)))\.ts$/],
    ['shared', sharedPlacementModules],
    ['generator', /\/src\/worldgen\/full-scanner\.ts$/],
    ['approx', /\/src\/worldgen\/classic-scanner\.ts$/],
  ],
  'scene-art-worker': [
    // Keep both namespace adapters with the files they expose. Otherwise
    // each painter waits for two tiny scripts before it can load the tables
    // and the edge sampler, even when those modules are already cached.
    ['scene-tables', /virtual:noitamap-worker\/inputs$|\/lib\/noita-telescope-vm\/js\/(?:pixel_scene_generation|settings|potion_config)\.js$|\/src\/worldgen\/(?:full-scene-data|full-settings|generation-settings|materials\/full)\.ts$/],
    ['scene-edges', /virtual:noitamap-worker\/detail$|\/src\/telescope\/(?:scene-paint|scene-texture-entry|scene-material-edges|watercave-scene|terrain-backgrounds|terrain-scenes|scene-material-grid|terrain-material-atlas|terrain-material-table|terrain-material-colors)\.ts$/],
  ],
  'instant-terrain-worker': [
    // Prewarm can run while archives are unavailable. Restore needs only
    // the engine table, while a new upload also runs the material builder.
    ['shader', /\/src\/telescope\/terrain-shader-prewarm\.ts$/],
    ['engine', /\/src\/telescope\/terrain-engine\.ts$/],
    ['materials', /\/src\/telescope\/shared-instant-terrain\.ts$/],
  ],
  'cpu-terrain-worker': [
    ['edges', /\/src\/telescope\/worker-edge-raster\.ts$/],
    ['surface', /\/src\/telescope\/ng-plus-surface-(?:raster|landmarks)\.ts$/],
    ['materials', /\/src\/telescope\/cpu-terrain-core\.ts$/],
  ],
} as const;

type Role = keyof typeof plans;
const phases: Partial<Record<Role, Record<string, string[]>>> = {
  'cpu-terrain-worker': {
    // Edge preparation already imports these two dependencies together.
    sampling: ['./world-material-sampler', './scene-material-grid'],
  },
  'pw-worker': {
    // The two side scanners take on scene clipping and snapshot writes
    // together after their placements reach the viewer.
    publish: ['./snapshot-storage', './clipping-transfer', './gpu-viewport-compositor', './compiled-clipping'],
    templates: ['noita-telescope-full-pixels/generator_config.js', 'noita-telescope-full-pixels/png_sanitizer.js'],
  },
  'scene-art-worker': {
    inputs: [
      '../worldgen/full-scene-data', 'noita-telescope-full-pixels/potion_config.js',
      'noita-telescope-full-pixels/settings.js', './unpack-scene-inputs', './telescope-assets', '../data-archive',
    ],
    // The existing painter needs both the material atlas and the color
    // sampler. Resolve them in the same import as the placement grid.
    detail: [
      './terrain-scenes', './scene-material-grid', './scene-material-edges', './watercave-scene',
      './terrain-backgrounds', './world-material-sampler', 'noita-telescope-full-pixels/edge_decals.js',
      './mountain-stamp-materials', './terrain-material-colors', './terrain-material-atlas',
    ],
  },
  'instant-terrain-worker': {
    prepare: ['./shared-instant-terrain', 'noita-telescope-full-pixels/generator_config.js'],
  },
};

const sharedNames = new Set(['codec', 'engine-table', 'material-table', 'full-material-table', 'spell-table', 'spawn-table', 'UPNG', 'rolldown-runtime']);
const prefix = 'virtual:noitamap-worker/';

function workerGroups(role: Role) {
  return {
    includeDependenciesRecursively: true,
    groups: [
      { name: 'UPNG', test: /\/src\/worldgen\/png-reader\.ts$|\/node_modules\/(?:upng-js|pako)\//, priority: 536 },
      { name: 'codec', test: /\/node_modules\/(?:fflate|fast-png|iobuffer)\//, priority: 535 },
      { name: 'engine-table', test: /virtual:noitamap-terrain\/engine-tables\.js$|\/src\/worldgen\/terrain\/simplex\.ts$/, priority: 530 },
      { name: 'spell-table', test: /\/lib\/noita-telescope-vm\/js\/spells\.js$/, priority: 530 },
      { name: 'spawn-table', test: /\/lib\/noita-telescope-vm\/js\/spawn_function_config\.js$/, priority: 530 },
      { name: 'full-material-table', test: /virtual:noitamap-telescope-table\/full\/material_data\.json/, priority: 530 },
      { name: 'material-table', test: /virtual:noitamap-telescope-table\/default\/material_data\.json/, priority: 530 },
      // Reserve the entry's static dependency graph before recursive groups.
      // A warmup request can prepare the kernel without evaluating a scanner.
      { name: 'shell', tags: ['$initial' as const], priority: 500 },
      ...plans[role].map(([name, test], index) => ({ name, test, priority: 400 - index })),
    ],
  };
}

/** Each nested Vite build gets a fresh plugin. Re-export the requested
 * namespaces from one virtual module per loading phase so dynamic imports
 * share a URL and retain their original namespace objects. */
export function workerChunks(root: string): Plugin {
  const imports = new Map<string, string>();
  const modules = new Map<string, string>();
  let role: Role | undefined;
  let workerId = '', assetsDir = 'assets';
  return {
    name: 'worker-chunks',
    // Run after TypeScript erases import types.
    enforce: 'post',
    configResolved(config) { assetsDir = config.build.assetsDir; },
    options(options) {
      imports.clear();
      modules.clear();
      const input = options.input;
      const entries = typeof input === 'string' ? [input] : Array.isArray(input) ? input : Object.values(input ?? {});
      const files = entries.map(entry => relative(root, entry).replace(/\\/g, '/')).sort();
      workerId = createHash('sha256').update(files.join('|')).digest('hex').slice(0, 8);
      role = files.length === 1 ? (Object.keys(plans) as Role[]).find(name => files[0] === 'src/telescope/' + name + '.ts') : undefined;
      if (!role) return;
      for (const [phase, list] of Object.entries(phases[role] ?? {})) {
        const key = prefix + phase;
        const exports = list.map((id, index) => {
          const file = id.startsWith('.') ? resolve(root, 'src/telescope', id + '.ts') : id;
          imports.set(id, `import("${key}").then(m => m.g${index})`);
          if (role === 'scene-art-worker' && id === 'noita-telescope-full-pixels/potion_config.js') {
            const subset = prefix + 'paint-colors';
            modules.set(subset, `export { MATERIAL_COLOR_CONVERSION } from ${JSON.stringify(file)};`);
            return `export * as g${index} from ${JSON.stringify(subset)};`;
          }
          if (role === 'scene-art-worker' && id === '../worldgen/full-scene-data') {
            const subset = prefix + 'paint-scenes';
            modules.set(subset, `export { PIXEL_SCENE_DATA, injectPixelSceneData, injectPixelSceneSpawnData, ensureScenePixels,
              initPixelSceneTextures, recolorPixelSceneForBiome, recolorPixelScene, texturePixelSceneForBiome } from ${JSON.stringify(file)};`);
            return `export * as g${index} from ${JSON.stringify(subset)};`;
          }
          return `export * as g${index} from ${JSON.stringify(file)};`;
        });
        modules.set(key, exports.join('\n'));
      }
    },
    resolveId(id) { if (modules.has(id)) return '\0' + id; },
    load(id) { if (id.startsWith('\0' + prefix)) return modules.get(id.slice(1)); },
    transform: {
      filter: { id: /\/src\/telescope\/[^/]+\.ts$/ },
      handler(code) {
        if (!imports.size || !code.includes('import(')) return;
        const updated = code.replace(/\bimport\((["'])([^"']+)\1\)/g, (match, _quote, specifier) => imports.get(specifier) ?? match);
        if (updated !== code) return { code: updated, map: null };
      },
    },
    outputOptions(output) {
      const group = role && !output.manualChunks && output.codeSplitting === undefined;
      return { ...output,
        ...(group && { codeSplitting: workerGroups(role!) }),
        // The entry can contain its own startup code when no other chunk
        // imports the shell. Use the same public URL scheme in both graphs.
        ...(group && !output.sourcemap && { entryFileNames: `${assetsDir}/${role}-initial-[hash].js` }),
        chunkFileNames(chunk) {
          if (group && !output.sourcemap && chunk.name === 'shell')
            return `${assetsDir}/${role}-initial-[hash].js`;
          // Different worker builds can produce identical chunks with distinct
          // sourceMappingURLs. Share immutable chunks only without source maps.
          const shared = group && !output.sourcemap && sharedNames.has(chunk.name);
          return `${assetsDir}/worker-${shared ? 'shared' : workerId}-[name]-[hash].js`;
        },
        sourcemapFileNames: `${assetsDir}/worker-${workerId}-[name]-[hash].js.map`,
      };
    },
    generateBundle(options, bundle) {
      if (!role || options.sourcemap) return;
      const entry = Object.values(bundle).find(file => file.type === 'chunk' && file.isEntry);
      if (entry?.type !== 'chunk' || entry.imports.length !== 1) return;
      const shell = bundle[entry.imports[0]];
      if (shell?.type !== 'chunk' || shell.name !== 'shell' ||
          !shell.fileName.startsWith(`${assetsDir}/${role}-initial-`) ||
          entry.code.trim() !== `import"./${basename(shell.fileName)}";`) return;
      // Rolldown can emit a worker entry containing only a side-effect
      // import. Start the already hashed module directly. Keep its URL so
      // later imports share the same module and never run the shim twice.
      delete bundle[shell.fileName];
      Object.assign(entry, { fileName: shell.fileName, code: shell.code,
        imports: shell.imports, dynamicImports: shell.dynamicImports, modules: shell.modules });
    },
  };
}
