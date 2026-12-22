import type { GenerationResult, PixelScene } from './telescope-adapter';
import { placementMasks } from './lukki-scenes';
import { trapCoverageInput, type TrapCoverageInput } from './trap-coverage-input';

export type TrapInput = { grid?: TrapCoverageInput; archives?: string[] };

export function trapInput(result: GenerationResult, skip: boolean): TrapInput | undefined {
  if (skip) return;
  if (result.bakedTrapRenderIds?.length) return { archives: result.bakedTrapRenderIds };
  if (!result.tileLayers?.length) return;
  const grid = trapCoverageInput(result);
  if (grid) return { grid };
}

// A room can occupy empty Wang cells or carve through existing terrain.
// Reuse the cleaned foreground masks for authored trap sites.
export function trapRooms(result: GenerationResult, input?: TrapInput) {
  if (!input?.grid) return;
  const sites: PixelScene[] = [], keys = new Set<string>();
  for (const group of Object.values(result.pixelScenesByPW ?? {})) for (const scene of group) {
    if (!/^(crypt|pyramid|wizardcave|the_sky|the_end)\//.test(scene.key)) continue;
    keys.add(scene.key);
    sites.push(scene);
  }
  return placementMasks(sites, keys);
}
