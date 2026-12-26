import { dirname, resolve } from 'node:path';

/** Use Noitamap's synchronous inputs and gameplay rules only for the two reviewed forks.
 * Vite can pass a relative import, an alias, or its already expanded path. */
export function wandInputResolver(root: string, directories: string[]) {
  const normalized = (path: string) => path.replaceAll('\\', '/');
  const classic = normalized(resolve(root, 'lib/noita-telescope/js'));
  const full = normalized(resolve(root, 'lib/noita-telescope-vm/js'));
  const sources = new Map<string, string>();
  for (const [index, path] of directories.entries()) {
    const dir = normalized(path);
    if (dir !== classic && dir !== full) continue;
    const alias = index === 0 ? 'noita-telescope' : 'noita-telescope-full-pixels';
    const fork = dir === full ? 'full' : 'classic';
    const runtime = fork + '-runtime.ts';
    for (const [input, local] of [
      ['wand_config.js', 'config.js?fork=' + fork],
      ['unlocks.js', 'unlocks.ts?fork=' + fork],
      ['spell_generator.js', runtime],
      ['gun_generation.js', runtime],
      ['wand_generation.js', runtime],
      ['utility_box_generation.js', runtime],
      ['potion_generation.js', runtime],
      ['enemy_config.js', '../encounters/tables.ts?fork=' + fork],
      ['spawn_function_config.js', '../encounters/tables.ts?fork=' + fork],
      ['perks.js', '../encounters/' + fork + '-perks.ts'],
      ['potion_config.js', '../materials/' + fork + '.ts'],
      ['spells.js', 'spells.js'],
      ['spawn_config.js', 'altars.js'],
    ]) {
      const file = normalized(resolve(root, 'src/worldgen/wands', local));
      sources.set(dir + '/' + input, file);
      sources.set(alias + '/' + input, file);
    }
  }
  return (id: string, importer?: string) => {
    if (!/(?:^|[/\\])(?:(?:wand|enemy|spawn|spawn_function|potion)_config|spells|unlocks|perks|spell_generator|(?:gun|wand|utility_box|potion)_generation)\.js$/.test(id)) return;
    const path = importer && id.startsWith('.') ? resolve(dirname(importer), id) : id;
    return sources.get(normalized(path));
  };
}
