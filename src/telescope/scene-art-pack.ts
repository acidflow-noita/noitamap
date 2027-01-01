import type { ScenePixelRuns } from './scene-pixel-runs';

export type FlatSceneArt = { width: number; height: number; bytes: Uint8Array; format?: 'png' | 'webp' };
export type SceneLayer = ScenePixelRuns & { path: string; preserveAlpha: boolean };
export type SceneArt = { background?: SceneLayer; visual?: SceneLayer; border?: SceneLayer; flat?: FlatSceneArt; stamp?: ScenePixelRuns };

type Layer = { width: number; height: number; data: Uint8Array | Uint8ClampedArray };

/** Source-over is just a copy for opaque pixels. Stop at the first
 * partially transparent pixel so each browser still does its own alpha
 * blending. This also preserves layering when the final pixel is opaque. */
export function flattenOpaqueLayers(width: number, height: number, layers: (Layer | null)[]) {
  const result = new Uint8ClampedArray(width * height * 4);
  for (const image of layers) {
    if (!image) continue;
    for (let y = 0; y < Math.min(image.height, height); y++) {
      const row = y * image.width, dst = y * width;
      for (let x = 0; x < Math.min(image.width, width); x++) {
        const i = (row + x) * 4;
        if (!image.data[i + 3]) continue;
        if (image.data[i + 3] !== 255) return;
        const j = (dst + x) * 4;
        result[j] = image.data[i];
        result[j + 1] = image.data[i + 1];
        result[j + 2] = image.data[i + 2];
        result[j + 3] = 255;
      }
    }
  }
  return result;
}
