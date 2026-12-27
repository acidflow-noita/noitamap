import type { painterFromArchive } from '../sky/art';
import type { SkyMatte, MatteRect } from '../sky/matte';

// Use exactly the same mask for the offline overview and the interactive board.
export function referencePainter(matte: SkyMatte, paint: Awaited<ReturnType<typeof painterFromArchive>>) {
  return async (rect: MatteRect) => {
    const mask = await matte.raster(rect);
    if (!mask) return null;
    // The captured foreground supplies the last pixel of each silhouette.
    for (let i = 0; i < mask.length; ++i) if (mask[i]) mask[i] = 255;
    return paint(rect, mask);
  };
}

// The regular sky mask alone would paint over the moon, buildings and actors
// present in the reference capture. Fill black exterior air and place sky
// behind transparent scenery. Opaque foreground colors stay unchanged.
export function fillReferenceSky(pixels: Uint8ClampedArray, sky: Uint8ClampedArray) {
  let changed = false;
  for (let i = 0; i < sky.length; i += 4) {
    if (!sky[i + 3]) continue;
    const alpha = pixels[i + 3];
    if (alpha === 255 && (pixels[i] | pixels[i + 1] | pixels[i + 2])) continue;
    const weight = alpha === 255 ? 0 : alpha / 255;
    for (let c = i; c < i + 3; c++) pixels[c] = sky[c] + weight * (pixels[c] - sky[c]);
    pixels[i + 3] = 255;
    changed = true;
  }
  return changed;
}
