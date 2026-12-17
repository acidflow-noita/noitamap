import type { GenerationResult } from './telescope-adapter';

/** The three captured backgrounds cover 105 chunks on each side of world zero. */
export const CAPTURE_X_LIMIT = 105 * 512;

export function captureWorlds(gameMode?: string, isNGP = false): number[] {
  return isNGP || gameMode === "nightmare" ? [0, -1, 1, -2, 2] : [-1, 0, 1];
}

export function visibleWorldSpan(pw: number, worldWidth: number, gameMode?: string, isNGP = false) {
  const origin = (pw - 0.5) * worldWidth;
  if (!isNGP && gameMode !== "nightmare") return { minX: origin, width: worldWidth };
  const minX = Math.max(-CAPTURE_X_LIMIT, origin);
  return { minX, width: Math.max(0, Math.min(CAPTURE_X_LIMIT, origin + worldWidth) - minX) };
}

/** The wrapper stores all seven fixed Essence Eaters in the middle world's
 * records using absolute X coordinates. A single scan or bake can still be
 * part of a full map. Limit the viewer's records only in main-world mode,
 * after assigning IDs so subsequent POI links retain their original indices. */
export function limitMainWorldPOIs(result: Pick<GenerationResult, 'poisByPW' | 'worldSize'>): void {
  const main = result.poisByPW['0,0'];
  if (!main || !result.worldSize) return;
  const { minX, width } = visibleWorldSpan(0, result.worldSize * 512);
  const outside = (poi: typeof main[number]) => poi.item === 'essence_eater' &&
    (poi.x < minX || poi.x >= minX + width);
  if (main.some(outside)) result.poisByPW['0,0'] = main.filter(poi => !outside(poi));
}

/** A side deployment includes the captured strip of its next neighbour on 64-chunk maps. */
export function bakedWorldMembers(pw: number, gameMode?: string, isNGP = false): number[] {
  return (isNGP || gameMode === "nightmare") && pw !== 0 ? [pw, 2 * pw] : [pw];
}

export function bakedWorldSpan(pw: number, worldWidth: number, gameMode?: string, isNGP = false) {
  const slices = bakedWorldMembers(pw, gameMode, isNGP).map(world => visibleWorldSpan(world, worldWidth, gameMode, isNGP));
  const minX = Math.min(...slices.map(slice => slice.minX));
  return { minX, width: Math.max(...slices.map(slice => slice.minX + slice.width)) - minX };
}
