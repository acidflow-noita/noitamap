/** Shade original game image pixels with the selected normal-mapped material.
 * @param {{data: Uint8Array | Uint8ClampedArray, width: number, height: number}} image
 * @param {ArrayLike<number>} color RGB channels of Graphics.color, in [0, 255].
 */
export function shadePhysicsShape(image, color) {
  const data = new Uint8ClampedArray(image.data);
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    // The Regular capture's two scale stones give the same lighting curve.
    // RG encodes a 2D surface normal. For an upright body the light is above
    // it. Back-facing pixels retain 30% of Graphics.color, with no glow added.
    const nx = data[i] - 127.5;
    const ny = data[i + 1] - 127.5;
    const light = 0.3 + 0.7 * Math.max(0, -ny / Math.hypot(nx, ny));
    for (let c = 0; c < 3; c++) data[i + c] = Math.floor(color[c] * light);
  }
  return { data, width: image.width, height: image.height };
}
