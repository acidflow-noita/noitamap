import type { TerrainViewportPlan } from './terrain-viewport-compositor';
import { WORLD_TOP, WORLD_HEIGHT } from './terrain-metadata';

export function worldBounds(size: number, worlds: number[]) {
  const width = size * 512;
  return { x: (Math.min(...worlds) - .5) * width, y: WORLD_TOP - WORLD_HEIGHT,
    width: (Math.max(...worlds) - Math.min(...worlds) + 1) * width, height: WORLD_HEIGHT * 3 };
}

export function clippingPart(bounds: Pick<TerrainViewportPlan, 'x' | 'y' | 'width' | 'height'>, variant?: string) {
  return "clipping/v2/" + JSON.stringify([bounds, variant]);
}
