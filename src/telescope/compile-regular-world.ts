import type { WorldScanner } from '../worldgen/scanner';
import { finalizeGeneration } from './finalize-generation';
import { correctWorldSpawns, completeWorldPlacements } from './world-corrections';
import { applyOrbCollection } from './orb-collection';
import { encodeInventory } from './world-inventory';
import type { PixelScene, POI, GenerateOptions } from './telescope-adapter';

type Input = Pick<GenerateOptions, 'seed' | 'gameMode' | 'ngPlus' | 'dailySeed' | 'unlocks' | 'pillarFlags'> & {
  pw: number; worldSize: number; worldCenter: number; fullPixels: boolean; biomeData: { pixels: Uint32Array };
};

/** Apply the same placement rules on each scanner before it gives up ownership.
 * A packet contains every plane of one horizontal world, in game order. */
export function compileRegularWorld(input: Input, rules: WorldScanner, pois: POI[], scenes: PixelScene[]) {
  const { seed, worldSize, worldCenter, pw, biomeData } = input;
  if (!input.fullPixels || input.gameMode !== 'normal' || input.ngPlus !== 0 || input.dailySeed ||
      ![0, -1, 1].includes(pw) || worldSize !== 70 || worldCenter !== 35)
    throw new Error('Unsupported world compilation');
  const key = pw + ',0';
  const world = { seed, worldSize, worldCenter, biomeData, gameMode: 'normal', isNGP: false, ngPlus: 0,
    dailySeed: false, parallelWorlds: [pw], poisByPW: { [key]: pois }, pixelScenesByPW: { [key]: scenes } };
  world.poisByPW[key] = correctWorldSpawns(pois, pw, world, input, rules);
  completeWorldPlacements(world, input, rules);
  const fixed = finalizeGeneration(world);
  applyOrbCollection(fixed.poisByPW, input.unlocks);
  const final = fixed.poisByPW[key];
  return { scenes: fixed.pixelScenesByPW[key], count: final.length, ...encodeInventory(key, final) };
}
