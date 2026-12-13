import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

/** Give the native generator the exact same decoded entrance image used
 * by the fallback. The two forks keep independent template registries. */
export function exposeWangOverlay(source: string, id: string) {
  const hash = createHash('sha256').update(source.replace(/\r\n/g, '\n')).digest('hex');
  if (hash !== 'd14601cc35908b023d66913fb998f33de10259ca5ddeeeb282a69da957eb58e3')
    throw new Error(`Review changed Telescope Mines overlay: ${id}`);
  // The original fire-and-forget read can finish after the first Mines
  // region. Its four-color mask is already part of the immutable templates.
  const reader = resolve(import.meta.dirname, '../src/telescope/template-inputs.ts');
  return source.replace('import { loadPNG } from "./png_sanitizer.js";',
    `import { preparedTemplate } from ${JSON.stringify(reader)};`)
    .replace(/async function preloadOverlays\(\) \{[\s\S]*?preloadOverlays\(\);[^\n]*\n\/\/ TODO: Preload[^\n]*/,
      `BiomeOverlays.coalmine.image = preparedTemplate(BiomeOverlays.coalmine.path);
       if (!BiomeOverlays.coalmine.image) throw Error("Missing Mines entrance");`)
    + '\nexport function mineOverlay() { return BiomeOverlays.coalmine.image; }\n';
}

/** Install after the pinned generator has passed its source checks. Preserve
 * layout order, mask ownership and both fallback branches. */
export function useWangKernel(source: string) {
  const marker = 'let finalPath = null;';
  if (source.split(marker).length !== 2) throw new Error('Review changed Wang attempt boundary');
  const helper = resolve(import.meta.dirname, '../src/telescope/wang-region.ts');
  const imports = `import { tryWangRegion } from ${JSON.stringify(helper)};
import { mineOverlay } from './biome_hacks.js';
import { BLOCKED_COLORS } from './pixel_scene_config.js';
`;
  const post = source
    .replace('if (valid && rawResult) {', '$&\n                if (!nativeFinished) {')
    .replace('const mineContacts = biomeName', '}\n                $&')
    .replace('if (rawResult.width > 1024 || rawResult.height > 1028)',
      'if (!nativeFinished && (rawResult.width > 1024 || rawResult.height > 1028))');
  if (!post.includes('if (!nativeFinished &&') || !post.includes('if (!nativeFinished)'))
    throw new Error('Review changed Wang finalization');
  return imports + post.replace(marker, `$&
            let nativeFinished = false;
            if (RESTORE_BLOCKED_ROOMS && !yieldControl && !BYPASS_PATHFINDING) {
                const box = bboxes[i];
                const { width, height } = calculateMapDimensions(box);
                const mine = usesMinesTemplate(conf.wangFile);
                const blocked = mine || conf.wangFile.endsWith('excavationsite.png');
                const finish = biomeName === 'coalmine' && (width > 1024 || height > 1024)
                    ? undefined : { colors: conf.randomColors };
                const result = tryWangRegion(conf.wangData, width, height + 4,
                    box[0], box[1], worldSeed, ngPlus, currentRerolls,
                    box[3] - box[1] + 1 <= BIOME_PATH_HEIGHT_LIMIT_CHUNKS,
                    getPathStartSegment(box, width, height, conf.wangFile, ngPlus > 0, gameMode),
                    mine, gameMode === 'nightmare', mine ? mineOverlay() : undefined,
                    blocked ? BLOCKED_COLORS : undefined, finish);
                if (result) {
                    nativeFinished = !!finish;
                    rawResult = result.region;
                    finalPath = result.path;
                    valid = true;
                }
            }`);
}

/** Only layout workers consume the packed protocol. Main-thread scans
 * retain their existing object representation and cooperative yields. */
export function exposeWangScan(source: string) {
  const helper = resolve(import.meta.dirname, '../src/telescope/wang-scan.ts');
  return `import { tryWangScan } from ${JSON.stringify(helper)};
${source}
export function prescanWorkerRows(layers, isNGP, gameMode) {
    if (TILE_SIZE === 10) return tryWangScan(layers, isNGP, gameMode, BIOME_SPAWN_FUNCTION_MAP, tileToWorldCoordinates);
}
`;
}
