/** Scene rules adapted from Lymm37/noita-telescope, copyright (c) 2026 Lymm.
 * MIT license in ../wands/LICENSE.txt. */
export type SceneIndex = (biome: string, name: string) => string;

export function sceneFamily(biome: string) {
  if (biome.includes('temple')) return 'temple';
  if (biome.includes('pyramid')) return 'pyramid';
  if (biome.includes('mountain')) return 'mountain';
}

export function sceneIndex(config: Record<string, unknown>, general: ReadonlySet<string>): SceneIndex {
  return (biome, name) => {
    const family = sceneFamily(biome);
    const group = family ?? (biome && config[biome] && !general.has(name) ? biome : 'general');
    return group + '/' + name;
  };
}

const folders: Record<string, string> = {
  coalmine_alt: 'coalmine', excavationsite_cube_chamber: 'excavationsite',
  snowcave_secret_chamber: 'snowcave', sandcave: 'snowcastle', snowcastle_cavern: 'snowcastle',
  snowcastle_hourglass_chamber: 'snowcastle', rainforest_open: 'rainforest',
  rainforest_dark: 'rainforest', vault_frozen: 'vault', the_end: 'crypt', the_sky: 'crypt', scale: 'overworld',
};

export function sceneFolder(biome: string) {
  return folders[biome] ?? sceneFamily(biome) ?? biome;
}
