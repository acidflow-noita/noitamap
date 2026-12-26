import { expect, it } from 'vitest';
import { resolve } from 'node:path';
import { workerChunks } from '../build_scripts/vite-worker-chunks';

const root = resolve(import.meta.dirname, '..');
function worker(name: string) {
  const plugin = workerChunks(root) as any;
  plugin.configResolved({ build: { assetsDir: 'build' } });
  plugin.options({ input: resolve(root, 'src/telescope', name + '.ts') });
  return plugin;
}

it('shares only identical content-hashed helpers and isolates worker-specific source maps', () => {
  const pw = worker('pw-worker'), scene = worker('scene-art-worker');
  const output = (plugin: any, name: string, sourcemap = false) =>
    plugin.outputOptions({ sourcemap }).chunkFileNames({ name });
  for (const name of ['UPNG', 'rolldown-runtime', 'material-table', 'full-material-table', 'engine-table', 'spell-table', 'spawn-table', 'codec']) {
    expect(output(pw, name)).toBe('build/worker-shared-[name]-[hash].js');
    expect(output(pw, name)).toBe(output(scene, name));
    expect(output(pw, name, true)).not.toBe(output(scene, name, true));
  }
  expect(output(pw, 'shell')).not.toBe(output(scene, 'shell'));
  expect(pw.outputOptions({}).entryFileNames).toBe(output(pw, 'shell'));
  expect(pw.outputOptions({ sourcemap: true, entryFileNames: 'dev.js' }).entryFileNames).toBe('dev.js');
  expect(pw.outputOptions({ manualChunks: {}, entryFileNames: 'custom.js' }).entryFileNames).toBe('custom.js');
  expect(pw.outputOptions({ sourcemap: true }).sourcemapFileNames)
    .not.toBe(scene.outputOptions({ sourcemap: true }).sourcemapFileNames);
});

it('reuses a worker shell only for a pure redirect without source maps', () => {
  const plugin = worker('pw-worker');
  const fileName = 'build/pw-worker-initial-unique.js';
  function emit(extra = '', sourcemap = false) {
    const entry = { type: 'chunk', fileName: 'build/pw-worker-entry.js', isEntry: true,
      imports: [fileName], code: 'import"./pw-worker-initial-unique.js";' + extra };
    const shell = { type: 'chunk', name: 'shell', fileName, imports: ['codec.js'],
      dynamicImports: ['scanner.js'], modules: {}, code: 'self.onmessage = load;' };
    const bundle = { [entry.fileName]: entry, [fileName]: shell };
    plugin.generateBundle({ sourcemap }, bundle);
    return Object.values(bundle);
  }
  expect(emit()).toEqual([expect.objectContaining({ isEntry: true, fileName,
    imports: ['codec.js'], dynamicImports: ['scanner.js'], code: 'self.onmessage = load;' })]);
  expect(emit('install();')).toHaveLength(2);
  expect(emit('', true)).toHaveLength(2);
});

it('retains the dynamic loading boundaries for worker startup, templates and the two generation modes', () => {
  const plugin = worker('pw-worker');
  const template = "import('noita-telescope-full-pixels/generator_config.js')";
  const png = 'import("noita-telescope-full-pixels/png_sanitizer.js")';
  const text = plugin.transform.handler(`Promise.all([${template}, ${png}])`).code;
  expect(text.match(/import\("virtual:noitamap-worker\/templates"\)/g)).toHaveLength(2);
  expect(text).toContain('m.g0');
  expect(text).toContain('m.g1');
  const module = plugin.load(plugin.resolveId('virtual:noitamap-worker/templates'));
  expect(module).toContain('generator_config.js');
  expect(module).toContain('png_sanitizer.js');
  expect(module).not.toContain('full-scanner');
  expect(plugin.transform.handler("import('./classic-scanner')")).toBeUndefined();
  const groups = plugin.outputOptions({}).codeSplitting.groups;
  const selection = (id: string) => groups.find((g: any) => g.test?.test(id))?.name;
  for (const name of ['biome-rows', 'biomes'])
    expect(selection('/src/worldgen/catalog/' + name + '.ts')).toBe('templates-index');
  expect(selection('/src/worldgen/catalog/scene-lists.js')).toBe('shared');
  expect(selection('/src/worldgen/full-biomes.ts')).toBe('templates-index');
  expect(selection(plugin.resolveId('virtual:noitamap-worker/templates'))).toBe('templates-index');
  expect(selection('/src/worldgen/png.ts')).toBe('templates-index');
  expect(selection('/src/worldgen/png-reader.ts')).toBe('UPNG');
  expect(selection('/node_modules/upng-js/UPNG.js')).toBe('UPNG');
  expect(selection('/node_modules/pako/index.js')).toBe('UPNG');
  expect(selection('/map/src/worldgen/tile-colors.ts')).toBe('shared');
  expect(selection('/map/src/worldgen/tile-overlays.ts')).toBe('shared');
  expect(selection('/src/worldgen/full-scanner.ts')).toBe('generator');
  expect(selection('/src/worldgen/classic-scanner.ts')).toBe('approx');
  for (const path of ['worldgen/nolla.ts', 'worldgen/spawn-grid.ts', 'worldgen/spawn-scanner.ts',
    'worldgen/generation-settings.ts', 'worldgen/generation-utils.ts', 'worldgen/biome-lookup.ts',
    'worldgen/edge-noise.ts', 'worldgen/biome-flags.ts',
    'worldgen/static-placements.ts', 'worldgen/static-items.ts', 'worldgen/static-scenes.ts',
    'worldgen/spawn-callbacks.ts', 'worldgen/enemy-callbacks.ts', 'worldgen/room-placements.ts', 'worldgen/chest-placements.ts',
    'telescope/pixel-scene-spawns.ts', 'worldgen/wands/tables.js', 'worldgen/wands/spells.js', 'worldgen/wands/altars.js']) {
    expect(selection('/src/' + path), path).toBe('shared');
  }
  expect(selection('/src/worldgen/background-callbacks.ts')).not.toBe('shared');
  for (const fork of ['classic', 'full']) for (const part of ['settings', 'utils', 'flags']) {
    expect(selection('/src/worldgen/' + fork + '-' + part + '.ts')).not.toBe('shared');
  }
  expect(selection('/src/worldgen/wands/config.js?fork=full')).not.toBe('shared');
  expect(selection('/src/worldgen/wands/config.js?fork=classic')).not.toBe('shared');
  expect(groups.find((g: any) => g.name === 'shell')?.tags).toEqual(['$initial']);
});

it('keeps shader-only and restore-only imports separate from material preparation', () => {
  const plugin = worker('instant-terrain-worker');
  for (const target of ['./terrain-shader-prewarm', './terrain-engine'])
    expect(plugin.transform.handler(`import('${target}')`)).toBeUndefined();
  const module = plugin.load(plugin.resolveId('virtual:noitamap-worker/prepare'));
  expect(module).toContain('shared-instant-terrain.ts');
  expect(module).not.toContain('terrain-shader-prewarm.ts');
  expect(module).not.toContain('terrain_renderer.js');
});

it('groups the post-scan jobs separately from the painter and the generator inputs', () => {
  const scan = worker('pw-worker'), painter = worker('scene-art-worker');
  for (const name of ['./snapshot-storage', './clipping-transfer', './gpu-viewport-compositor', './compiled-clipping']) {
    expect(scan.transform.handler(`import('${name}')`).code).toContain('virtual:noitamap-worker/publish');
    expect(painter.transform.handler(`import('${name}')`)).toBeUndefined();
  }
  for (const name of ['./terrain-material-colors', './terrain-material-atlas']) {
    expect(painter.transform.handler(`import('${name}')`).code).toContain('virtual:noitamap-worker/detail');
    expect(scan.transform.handler(`import('${name}')`)).toBeUndefined();
  }
});

it('leaves unrelated entries and explicit native chunk policies intact', () => {
  const plugin = worker('scene-art-worker');
  const imports = "import('./scene-material-grid')";
  expect(plugin.transform.handler(imports).code).toContain('virtual:noitamap-worker/detail');
  expect(plugin.outputOptions({ codeSplitting: false }).codeSplitting).toBe(false);
  expect(plugin.outputOptions({ manualChunks: () => undefined }).codeSplitting).toBeUndefined();
  for (const name of ['daily-asset-worker', 'marker-index-worker', 'world-search-worker']) {
    plugin.options({ input: resolve(root, 'src/telescope', name + '.ts') });
    expect(plugin.outputOptions({}).codeSplitting).toBeUndefined();
    expect(plugin.transform.handler(imports)).toBeUndefined();
  }
});

it('reuses the sampler and grid module when CPU edges are already loaded', () => {
  const plugin = worker('cpu-terrain-worker');
  for (const name of ['world-material-sampler', 'scene-material-grid']) {
    const source = plugin.transform.handler(`import('./${name}')`).code;
    expect(source).toContain('virtual:noitamap-worker/sampling');
  }
  expect(plugin.transform.handler("import('./cpu-terrain-core')")).toBeUndefined();
});

it('keeps live scene bindings and PNG fallback cleanup in the painter without exposing the generator', () => {
  const plugin = worker('scene-art-worker');
  const scenes = '../worldgen/full-scene-data';
  const transformed = plugin.transform.handler(`import('${scenes}')`).code;
  expect(transformed).toContain('virtual:noitamap-worker/inputs');
  const inputs = plugin.load(plugin.resolveId('virtual:noitamap-worker/inputs'));
  expect(inputs).toContain('virtual:noitamap-worker/paint-scenes');
  const api = plugin.load(plugin.resolveId('virtual:noitamap-worker/paint-scenes'));
  expect(api).toContain(JSON.stringify(resolve(root, 'src/worldgen/full-scene-data.ts')));
  for (const key of ['PIXEL_SCENE_DATA', 'injectPixelSceneData', 'injectPixelSceneSpawnData',
    'ensureScenePixels', 'initPixelSceneTextures', 'recolorPixelSceneForBiome',
    'recolorPixelScene', 'texturePixelSceneForBiome']) expect(api).toContain(key);
  expect(api).not.toContain('export *');
  expect(worker('pw-worker').transform.handler(`import('${scenes}')`)).toBeUndefined();
});
