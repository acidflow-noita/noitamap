import type { MatteRect } from './matte';

// All three regular captures share this upper band. Keep it in one bitmap
// so the first sky frame cannot split at a parallel-world boundary.
export const skyOverviewRect = { x: -53760, y: -31744, step: 64, width: 1680, height: 504 } as const;

export const skyOverviewVersion = 1;
export function bakedSkyOverviewName(seed: number, startedAt: number) {
  // A delayed request from yesterday's manifest can only load yesterday's sky.
  return `sky-overview-v${skyOverviewVersion}-${seed}-${startedAt}.webp`;
}

export function paintSkyOverview(capture: Uint8Array, paint: (rect: MatteRect, alpha: Uint8Array) => Uint8ClampedArray) {
  const { width, height } = skyOverviewRect;
  const count = width * height;
  if (capture.length !== count * 4) throw Error('Invalid regular sky overview');
  const alpha = new Uint8Array(count);
  for (let i = 0; i < count; i++) alpha[i] = capture[i * 4 + 3];
  const rgba = paint(skyOverviewRect, alpha);
  // At overview resolution the neutral WebP already contains the averaged
  // foreground. Add the sky's share once, just as on detailed capture tiles.
  for (let i = 0; i < rgba.length; i += 4) {
    const weight = rgba[i + 3] / 255;
    rgba[i] = capture[i] + rgba[i] * weight;
    rgba[i + 1] = capture[i + 1] + rgba[i + 1] * weight;
    rgba[i + 2] = capture[i + 2] + rgba[i + 2] * weight;
    rgba[i + 3] = 255;
  }
  return rgba;
}
