/** The baker's premultiplied 2:1 box filter. Missing children at image edges
 * are transparent. Keep the same channel rounding at every pyramid level.
 * @param {Uint8Array | Uint8ClampedArray} pixels
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array | Uint8ClampedArray} out Zero-initialized destination.
 */
export function reduceRgba2(pixels, width, height, out) {
  const w = Math.ceil(width / 2), h = Math.ceil(height / 2);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let a = 0,
        r = 0,
        g = 0,
        b = 0;
      for (let dy = 0; dy < 2; dy++)
        for (let dx = 0; dx < 2; dx++) {
          const sx = x * 2 + dx,
            sy = y * 2 + dy;
          if (sx >= width || sy >= height) continue;
          const i = (sy * width + sx) * 4,
            alpha = pixels[i + 3];
          a += alpha;
          r += pixels[i] * alpha;
          g += pixels[i + 1] * alpha;
          b += pixels[i + 2] * alpha;
        }
      const i = (y * w + x) * 4;
      if (a) {
        out[i] = Math.round(r / a);
        out[i + 1] = Math.round(g / a);
        out[i + 2] = Math.round(b / a);
        out[i + 3] = Math.round(a / 4);
      }
    }
}
