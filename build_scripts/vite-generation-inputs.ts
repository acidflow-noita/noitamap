import { dirname, resolve } from 'node:path';

const normalize = (id: string) => id.replaceAll('\\', '/');

/** Route only the two known generator roots, including imports made by
 * nested worker and shader modules. Each edition owns its settings and
 * biome table. Edge-noise arithmetic is shared by all consumers. */
export function generationInputResolver(root: string, directories: readonly string[]) {
  const classic = normalize(resolve(root, 'lib/noita-telescope/js'));
  const full = normalize(resolve(root, 'lib/noita-telescope-vm/js'));
  // A developer-supplied fork may own both the classic scene store and
  // placement rules. Keep its live bindings together when selected explicitly.
  const selected = directories[0] && normalize(directories[0]);
  const classicArt = normalize(resolve(root, 'src/worldgen/classic-art.ts'));
  const sources = new Map<string, string>();
  for (const [index, path] of directories.entries()) {
    const folder = normalize(path);
    if (folder !== classic && folder !== full) continue;
    const edition = folder === full ? 'full' : 'classic';
    for (const [source, target] of [
      ['settings', edition + '-settings'], ['utils', edition + '-utils'],
      ['wobble_flags', edition + '-flags'], ['edge_noise', 'edge-noise'],
      ['image_processing', edition + '-images'], ['png_sanitizer', 'png'],
      ['pixel_scene_generation', edition + '-scenes'],
      ['generator_config', edition + '-biomes'], ['pixel_scene_config', edition + '-pools'],
      ...(edition === 'full' ? [
        ['pixel_scene_visuals', 'scene-assets'], ['pixel_scene_backgrounds', 'scene-assets'],
        ['pixel_scene_edge_flags', 'scene-assets'], ['edge_decals', 'edge-decals'],
      ] : []),
    ]) {
      const file = normalize(resolve(root, 'src/worldgen', target + '.ts'));
      const name = '/' + source + '.js';
      sources.set(folder + name, file);
      if (index === 0) sources.set('noita-telescope' + name, file);
      if (folder === full) sources.set('noita-telescope-full-pixels' + name, file);
    }
  }
  return (id: string, importer?: string) => {
    if (id === './classic-scene-data' && selected && selected !== classic && importer && normalize(importer) === classicArt)
      return selected === full ? normalize(resolve(root, 'src/worldgen/full-scene-data.ts'))
        : selected + '/pixel_scene_generation.js';
    if (!/(?:^|[/\\])(?:settings|utils|wobble_flags|edge_noise|edge_decals|image_processing|png_sanitizer|generator_config|pixel_scene_(?:generation|config|visuals|backgrounds|edge_flags))\.js$/.test(id)) return;
    const source = normalize(id);
    if (importer && source.startsWith('.')) {
      return sources.get(normalize(resolve(dirname(normalize(importer)), source)));
    }
    return sources.get(source);
  };
}
