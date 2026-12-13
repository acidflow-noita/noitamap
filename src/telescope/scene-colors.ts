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
