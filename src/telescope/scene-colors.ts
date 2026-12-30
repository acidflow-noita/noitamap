import { isSkyOrHellRoom } from './terrain-metadata';

/** The cavern's backdrop extends through the walls into solid rock and
 * adjoining Hiisi Base platforms. Only paint where the material stencil
 * actually writes. Use its original alpha, before FORCE AIR is tinted away. */
export function clipCavernBackdrop(
  background: { width: number; height: number; data: Uint8ClampedArray },
  raw: { width: number; height: number; imgElement: Uint8Array | Uint8ClampedArray },
) {
  if (!raw?.imgElement || raw.width !== background.width || raw.height !== background.height)
    throw new Error('Mismatched hourglass cavern backdrop and material mask');
  const { data } = background;
  for (let i = 3; i < data.length; i += 4) {
    if (!raw.imgElement[i]) data[i] = 0;
  }
}

/** The sky and Hell reuse two Crypt stencils without its spawn callbacks.
 * Keep the scanner's input intact. The unbound lamp, ghost crystal and
 * scavenger codes leave the existing world alone. Noita treats the retired
 * chest color as biome fill (cloud in the sky, rock in Hell). */
export function roomMaterialPixels(key: string, pixels: Uint8Array | Uint8ClampedArray) {
  if (!isSkyOrHellRoom(key)) return pixels;
  let result = pixels;
  for (let i = 0; i < pixels.length; i += 4) {
    if (!pixels[i + 3]) continue;
    const rgb = pixels[i] << 16 | pixels[i + 1] << 8 | pixels[i + 2];
    if (rgb !== 0xc8c800 && rgb !== 0xc8001a && rgb !== 0xa07864 && rgb !== 0xffabab) continue;
    if (result === pixels) result = pixels.slice();
    result.fill(rgb === 0xffabab ? 255 : 0, i, i + 4);
  }
  return result;
}

/** Run before the optional liquid artwork pass. */
export function cleanSceneColors(recolored: Uint8ClampedArray | Uint8Array) {
  for (let i = 0; i < recolored.length; i += 4) {
    const pr = recolored[i],
      pg = recolored[i + 1],
      pb = recolored[i + 2];
    if (pr === 0xff && pg === 0x00 && pb === 0xff) {
      if (recolored[i + 3] === 0xff) {
        recolored[i] = 0x5a;
        recolored[i + 1] = 0x63;
        recolored[i + 2] = 0x69;
      }
    } else if (pr === 0x23 && pg === 0x5a && pb === 0x15) {
      // Music-machine spawn pixel (0x235a15) is registered as a spawn
      // function only in snowchasm, so telescope's clearSpawnPixels never
      // recognizes it in overworld scenes (music_machine_stand) and leaves
      // it as a raw teal dot. Scrub it to transparent.
      recolored[i + 3] = 0;
    }
  }
}

/** Preserve the exact air and placeholder treatment in both painters. */
export function sceneBitmapColors(src: Uint8ClampedArray | Uint8Array) {
  // Raw RGBA pixel data — fix placeholder colors
  const fixed = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    const r = src[i],
      g = src[i + 1],
      b = src[i + 2];
    // Magenta placeholder (0xff00ff) → transparent
    if (r === 0xff && g === 0x00 && b === 0xff) {
      fixed[i + 3] = 0;
      continue;
    }
    // Air color (0x000042) → transparent
    if (r === 0x00 && g === 0x00 && b === 0x42) {
      fixed[i + 3] = 0;
      continue;
    }
    fixed[i] = r;
    fixed[i + 1] = g;
    fixed[i + 2] = b;
    fixed[i + 3] = src[i + 3];
  }
  return fixed;
}
