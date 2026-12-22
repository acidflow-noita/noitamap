import { createHash } from 'node:crypto';
import { basename, relative, resolve } from 'node:path';
import type { Plugin } from 'vite';

const plans = {
  'pw-worker': [
    ['templates-index', /\/src\/telescope\/(?:template-inputs|zip-extraction-shim)\.ts$/],
    // Both forks consume these helpers. Assigning them to either fork would
    // load the other generator as well, including its top-level awaits.
    ['shared', /\/src\/telescope\/(?:spawn-lookups|spawn-projection|wang-region|worker-spawns|wang-layout|wang-scan|enemy-placement|telescope-app-shim)\.[tj]s$|virtual:noitamap-telescope-table\/default\/biome_flags\.json/],
    ['generator-config', /\/lib\/noita-telescope-vm\/js\/(?:generator_config|png_sanitizer)\.js$/],
    ['generator', /\/src\/telescope\/full-pixel-worker-exports\.ts$/],
    ['approx', /\/src\/telescope\/worker-telescope-exports\.ts$/],
  ],
  'scene-art-worker': [
    ['scene-tables', /\/lib\/noita-telescope-vm\/js\/(?:pixel_scene_generation|settings|potion_config)\.js$/],
    ['scene-edges', /\/lib\/noita-telescope-vm\/js\/gl\/(?:engine_resources|material_atlas)\.js$|\/src\/telescope\/(?:scene-material-edges|watercave-scene|terrain-backgrounds|terrain-scenes|scene-material-grid|terrain-material-colors)\.ts$/],
  ],
  'instant-terrain-worker': [
    // Prewarm can run while archives are unavailable. Restore needs only
    // the engine table, while a new upload also runs the material builder.
    ['shader', /\/src\/telescope\/terrain-shader-prewarm\.ts$/],
    ['engine', /\/lib\/noita-telescope-vm\/js\/gl\/engine_resources\.js$/],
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
      'noita-telescope-full-pixels/pixel_scene_generation.js', 'noita-telescope-full-pixels/potion_config.js',
      'noita-telescope-full-pixels/settings.js', './unpack-scene-inputs', './telescope-assets', '../data-archive',
    ],
    // The existing painter needs both the material atlas and the color
    // sampler. Resolve them in the same import as the placement grid.
    detail: [
      './terrain-scenes', './scene-material-grid', './scene-material-edges', './watercave-scene',
      './terrain-backgrounds', './world-material-sampler', 'noita-telescope-full-pixels/edge_decals.js',
      './mountain-stamp-materials', './terrain-material-colors', 'noita-telescope-full-pixels/gl/material_atlas.js',
    ],
  },
  'instant-terrain-worker': {
    prepare: ['./shared-instant-terrain', 'noita-telescope-full-pixels/generator_config.js'],
  },
};

const sharedNames = new Set(['codec', 'engine-table', 'material-table', 'spell-table', 'UPNG', 'rolldown-runtime']);
const prefix = 'virtual:noitamap-worker/';

function workerGroups(role: Role) {
  return {
    includeDependenciesRecursively: true,
    groups: [
      { name: 'codec', test: /\/node_modules\/(?:fflate|fast-png|iobuffer)\//, priority: 535 },
      { name: 'engine-table', test: /\/lib\/noita-telescope-vm\/js\/engine_resolve\/(?:engine_data|simplex_noise)\.js$/, priority: 530 },
      { name: 'spell-table', test: /\/lib\/noita-telescope-vm\/js\/(?:spells|spawn_function_config)\.js$/, priority: 530 },
      { name: 'material-table', test: /virtual:noitamap-telescope-table\/default\/material_data\.json/, priority: 530 },
      // Reserve the entry's static dependency graph before recursive groups.
      // Worker shims and fetch routing must run before any Telescope imports.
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
          if (role === 'scene-art-worker' && id === 'noita-telescope-full-pixels/pixel_scene_generation.js') {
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
