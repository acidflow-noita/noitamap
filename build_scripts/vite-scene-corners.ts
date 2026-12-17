import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

/** Only worker calls on an explicitly compiled Regular map can take this
 * route. Leave the pinned scene selection, RNG, variants and order intact. */
export function workerSceneCorners(root: string): Plugin {
  const path = resolve(root, 'lib/noita-telescope-vm/js/pixel_scene_generation.js').replace(/\\/g, '/');
  const helper = resolve(root, 'src/telescope/scene-corners.ts');
  return {
    name: 'worker-scene-corners',
    enforce: 'pre',
    transform(source, id) {
      if (id !== path) return;
      const hash = createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
      if (hash !== '06206280a05bce57867e068b8e08453c18dad4891b9ed43bb0c1482a9b165e88')
        throw Error('Review the full-pixel scene corner checks');
      const at = source.indexOf('export function loadRandomPixelScene(');
      const test = source.indexOf('const corners = [', at);
      const tail = source.indexOf('let variantKey =', test);
      const end = source.lastIndexOf('}', tail);
      if (at < 0 || test < 0 || tail < 0 || end <= test) throw Error('Missing scene bounds check');
      return `import { isCompiledScan, uniformSceneCorner } from ${JSON.stringify(helper)};
import { BIOME_COLOR_TO_NAME } from './generator_config.js';
function sceneCorner(data, name, x, y) {
    const direct = uniformSceneCorner(data, x, y, BIOME_COLOR_TO_NAME);
    return (direct === undefined ? getBiomeAtWorldCoordinates(data, x, y, false, 'normal', true).biome : direct) === name;
}
${source.slice(0, test)}
if (ng === 0 && gameMode === 'normal' && isCompiledScan(biomeData)) {
    if (!sceneCorner(biomeData, biomeName, x, y) ||
        !sceneCorner(biomeData, biomeName, x + w, y) ||
        !sceneCorner(biomeData, biomeName, x, y + h) ||
        !sceneCorner(biomeData, biomeName, x + w, y + h)) return null;
} else {
    ${source.slice(test, end)}
}
${source.slice(end)}`;
    },
  };
}
