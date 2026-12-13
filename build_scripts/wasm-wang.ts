import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

/** Give the native generator the exact same decoded entrance image used
 * by the fallback. The two forks keep independent template registries. */
export function exposeWangOverlay(source: string, id: string) {
  const hash = createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
  if (hash !== 'd14601cc35908b023d66913fb998f33de10259ca5ddeeeb282a69da957eb58e3')
    throw new Error(`Review changed Telescope Mines overlay: ${id}`);
  return source + '\nexport function mineOverlay() { return BiomeOverlays.coalmine.image; }\n';
}

/** Install after the pinned generator has passed its source checks. Preserve
 * layout order, postprocessing, mask ownership and both fallback branches. */
export function useWangKernel(source: string) {
  const marker = 'let finalPath = null;';
  if (source.split(marker).length !== 2) throw new Error('Review changed Wang attempt boundary');
  const helper = resolve(import.meta.dirname, '../src/telescope/wang-region.ts');
  const imports = `import { tryWangRegion } from ${JSON.stringify(helper)};
import { mineOverlay } from './biome_hacks.js';
import { BLOCKED_COLORS } from './pixel_scene_config.js';
`;
  return imports + source.replace(marker, `$&
            if (!yieldControl && !BYPASS_PATHFINDING) {
                const box = bboxes[i];
                const { width, height } = calculateMapDimensions(box);
                const mine = usesMinesTemplate(conf.wangFile);
                const blocked = mine || conf.wangFile.endsWith('excavationsite.png');
                const result = tryWangRegion(conf.wangData, width, height + 4,
                    box[0], box[1], worldSeed, ngPlus, currentRerolls,
                    box[3] - box[1] + 1 <= BIOME_PATH_HEIGHT_LIMIT_CHUNKS,
                    getPathStartSegment(box, width, height, conf.wangFile, ngPlus > 0, gameMode),
                    mine, gameMode === 'nightmare', mine ? mineOverlay() : undefined,
                    blocked ? BLOCKED_COLORS : undefined);
                if (result) {
                    rawResult = result.region;
                    finalPath = result.path;
                    valid = true;
                }
            }`);
}
