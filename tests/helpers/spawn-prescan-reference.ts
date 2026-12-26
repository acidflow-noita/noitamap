import { resolve } from 'node:path';
import type { Plugin } from 'vite';

/** The independent Vite build exercises the original linear RGB scan,
 * chunk gate, scene expansion and special item order in the pinned forks.
 * Both builds receive the same Mines open-path correction. */
export function referenceSpawnPrescan(root: string): Plugin {
  const forks = new Map(['full', 'classic'].map(name => [
    resolve(root, 'src/worldgen', name + '-placements.ts').replaceAll('\\', '/'),
    resolve(root, 'lib', name === 'full' ? 'noita-telescope-vm' : 'noita-telescope',
      'js/poi_scanner.js').replaceAll('\\', '/'),
  ]));
  const files = new Set(forks.values());
  return { name: 'reference-linear-spawn-prescan', enforce: 'pre', transform(code, id) {
    id = id.replaceAll('\\', '/');
    const file = forks.get(id);
    if (file) {
      return 'export { prescanSpawnFunctions, scanSpawnFunctions, getSpecialPoIs } from ' + JSON.stringify(file) + ';\n' +
        'export { addStaticPixelScenes } from ' + JSON.stringify(file.replace('/poi_scanner.js', '/static_spawns.js')) + ';\n' +
        'export { getPitBossDrops } from ' + JSON.stringify(file.replace('/poi_scanner.js', '/misc_generation.js')) + ';\n' +
        'export const prescanWorkerRows = undefined, createWorkerScan = undefined, projectWorkerSpawns = undefined;';
    }
    if (!files.has(id)) return;
    const prescan = code.match(/export function prescanSpawnFunctions\([\s\S]*?\n\}/)?.[0];
    if (!prescan?.includes('spawnFunctionIndex: index') || !code.includes('gameMode, spawn.fromPixelScene);'))
      throw new Error('Review changed reference scanner');
    return code.replace(prescan, prescan.replace('spawnFunctionIndex: index',
      'spawnFunctionIndex: index, ...(layer.mineContacts?.[srcIdx / 3] && { openPath: true })'))
      .replace('gameMode, spawn.fromPixelScene);', 'gameMode, spawn.fromPixelScene, spawn.openPath);');
  } };
}
