import { loadOnce } from './load-once';
import { useRenderPerfGeneration } from "../renderer_settings";

const full = loadOnce(() => import('./full-pixel-telescope-exports'));
const approximate = loadOnce(() => import('./telescope-exports'));

/** Select one complete fork, not a mixture of generation and rendering tables. */
export function loadTelescopeModules(
  fullPixels = useRenderPerfGeneration(),
): Promise<any> {
  return fullPixels ? full() : approximate();
}
