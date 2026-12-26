import {
  BIOME_DIMENSIONS, ORB_NAMES, copyBiomeTemplate, finishBiomeLayout,
  generateBiomeLayout, regularBiomeLayout, type BiomeLayout,
} from './biome-layout';
import { worldKernel } from '../telescope/world-kernel';

/** Only fetch the alternate painter when both the native and static paths
 * are unavailable. A blocked kernel never requires either Telescope fork. */
export async function layoutForSeed(
  seed: number, ngPlus: number, gameMode: string,
  base: Uint8Array | Uint8ClampedArray, fullPixels: boolean,
): Promise<BiomeLayout> {
  const layout = generateBiomeLayout(seed, ngPlus, gameMode, base, fullPixels, worldKernel());
  if (layout) return layout;
  if (ngPlus === 0 && gameMode === 'normal') return regularBiomeLayout(base);
  const pixels = copyBiomeTemplate(base, BIOME_DIMENSIONS.alternate);
  const { paintAlternateBiome } = await import('./alternate-biome');
  const orbs = paintAlternateBiome(seed, ngPlus, gameMode, pixels, fullPixels, ORB_NAMES);
  return finishBiomeLayout(pixels, orbs);
}
