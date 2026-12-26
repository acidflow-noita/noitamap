import { useRenderPerfGeneration } from '../renderer_settings';
import { loadOnce } from '../telescope/load-once';

const full = loadOnce(() => import('./full-art'));
const classic = loadOnce(() => import('./classic-art'));

export function loadWorldArt(fullPixels = useRenderPerfGeneration()) {
  return fullPixels ? full() : classic();
}

export type WorldArt = Awaited<ReturnType<typeof loadWorldArt>>;
