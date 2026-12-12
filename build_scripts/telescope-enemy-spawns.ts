import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

/** Use the same placement rules for both forks, including their workers.
 * Preserve each fork's enemy tables, special wands, and display settings. */
export function telescopeEnemySpawns(code: string, id: string) {
  const source = code.replace(/\r\n/g, '\n');
  const hash = createHash('sha256').update(source).digest('hex');
  if (hash !== '667c49523f7b9b9ab373e761570534448b030490586318bb3a701239a00ec8e2' &&
      hash !== '5e0a4bf9be39a44fd8a036460e212638731bfe1e1db82845d5375b293a821c84')
    throw new Error(`Review changed Telescope enemy placements: ${id}`);

  const helper = resolve(import.meta.dirname, '../src/telescope/enemy-placement.ts');
  const imports = `import { allowEnemySpawn, enemyRoll, placeEnemyGroup } from ${JSON.stringify(helper)};\n`;
  return imports + source
    .replace(/(export function spawnWithRandomOffset\([^\n]+|function spawnEntities\([^\n]+)\) \{/g,
      '$1, biome, callback) {')
    .replace(/(spawnWithRandomOffset\(ws, ng, x, y, spawnChoice, offsetX, offsetY, gameMode, perks)\);/,
      '$1, biome, callback);')
    .replace(/(spawnEntities\(ws, ng, [^\n]+spawnList, gameMode, perks)\);/g,
      '$1, 5, 5, biomeName, func);')
    // Both vertical worlds bind the_end.lua. Its trap callbacks seed their
    // table at x-1 before applying the individual entry's offset.
    .replaceAll("biomeName === 'wizardcave') ? -1 : 0;",
      "biomeName === 'wizardcave' || biomeName === 'the_end' || biomeName === 'the_sky') ? -1 : 0;")
    .replace(/const minCount = spawnChoice\.min_count[\s\S]*?(if \(giveWand\) \{[\s\S]*?giveWand = true;)[\s\S]*?(?=return spawns;)/,
      `placeEnemyGroup(prng, ws + ng, x + offsetX, y + offsetY, spawnChoice, biome, callback,
        (path, px, py, primary) => {
          if (primary) { $1 }
          if (!appSettings.showEnemies && !(primary && giveWand)) return;
          spawns.push({type: 'entity', entity: path.split('/').pop().replace('.xml', ''), x: px, y: py});
        });
      `)
    .replace('trustBiome=false) {', 'trustBiome=false, openPath) {')
    .replace('// Specific biome spawn functions', `
      if ((biomeName === 'excavationsite' || (biomeName === 'coalmine' && openPath)) &&
          (func === 'spawn_small_enemies' || func === 'spawn_big_enemies') &&
          !allowEnemySpawn(biomeData, biomeName, func, x, y, enemyRoll(prng), openPath)) return null;
    `);
}
