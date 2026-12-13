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
  const adjusted = imports + source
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
      // winter.lua disables potion spawns. Its inherited wand callback
      // has an empty item table and its shop callback has no shop loader.
      if (biomeName === 'winter_caves' &&
          (func === 'spawn_potions' || func === 'spawn_wands' || func === 'spawn_shopitem')) return null;
      if ((biomeName === 'excavationsite' || (biomeName === 'coalmine' && openPath)) &&
          (func === 'spawn_small_enemies' || func === 'spawn_big_enemies') &&
          !allowEnemySpawn(biomeData, biomeName, func, x, y, enemyRoll(prng), openPath)) return null;
    `);
  const boundary = adjusted.indexOf('export function spawnSwitch(');
  const setup = 'const prng = new NollaPrng(0);\n\tprng.SetRandomSeed(ws + ng, x, y);';
  const body = adjusted.slice(boundary);
  if (boundary < 0 || body.split(setup).length !== 2) throw new Error('Review spawn switch seed setup');
  const [start, dispatch] = body.split(setup);
  // The full-pixel fork can emit sprites from otherwise inactive sites.
  // Derive the participating function names from the pinned source.
  const background = adjusted.match(/function backgroundSpriteSpawn\([\s\S]*?\n\}/)?.[0] ?? '';
  const funcs = [...new Set(Array.from(background.matchAll(/func === '([^']+)'/g), m => m[1]))];
  // Both pinned switches dispatch by literal function name. Unimplemented
  // props and lights have no handler, side effects or local RNG draws.
  // Keep wobble remaps and background sprites independently of this list.
  const handlers = [...new Set(Array.from(dispatch.replace(/\/\*[\s\S]*?\*\//g, '')
    .matchAll(/\bfunc\s*===\s*['"]([^'"]+)['"]/g), match => match[1]))];
  const lookups = resolve(import.meta.dirname, '../src/telescope/spawn-lookups.ts');
  // Many table-only callbacks never draw from their own stream. Delay
  // coordinate seeding until the first use and share it within that call.
  const helpers = `
import { shortEntity } from ${JSON.stringify(lookups)};
export const placementFunctions = new Set([...${JSON.stringify(handlers)}, ...WOBBLE_REMAP_FUNCS]);
export const backgroundFunctions = new Set(${JSON.stringify(funcs)});
function spawnPrng(ws, ng, x, y) {
    ${setup}
    return prng;
}
`;
  return adjusted.slice(0, boundary).replace("path.split('/').pop().replace('.xml', '')", 'shortEntity(path)') +
    helpers + start.replace('const bg = func ?', 'const bg = func && backgroundFunctions.has(func) ?') +
    'let prng;' + dispatch.replace(/\bprng\b/g, '(prng ??= spawnPrng(ws, ng, x, y))');
}
