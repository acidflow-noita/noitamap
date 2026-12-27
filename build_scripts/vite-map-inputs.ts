import type { Plugin } from 'vite';
import type boundaries from '../src/data/biome_boundries_py.tailwind.json';
import type portals from '../src/portals/placements.json';

/** Keep the original export data for tools. The map and marker worker only
 * need map-space paths, placement rules and the set of portal names. */
export function mapInputsPlugin(): Plugin {
  return {
    name: 'map-display-inputs',
    apply: 'build',
    enforce: 'pre',
    transform: {
      filter: { id: /\/src\/(?:data\/biome_boundries_py\.tailwind|portals\/placements)\.json$/ },
      handler(source, id) {
        if (id.endsWith('/placements.json')) {
          const { recipes, entities } = JSON.parse(source) as typeof portals;
          return JSON.stringify({
            entities: Object.fromEntries(Object.keys(entities).map(name => [name, true])),
            recipes: recipes.map(({ keys, biomes, points }) => ({ keys, biomes, points })),
          });
        }
        const { biomes } = JSON.parse(source) as typeof boundaries;
        return JSON.stringify({
          biomes: biomes.map(({ name, filename, biome_color, svg_map_path }) =>
            ({ name, filename, biome_color, svg_map_path })),
        });
      },
    },
  };
}
