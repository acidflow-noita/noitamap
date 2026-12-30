/** Each instance owns a short-lived input/output pair. No view into WASM
 * memory escapes this call, even when a later kernel invocation grows it. */
interface BiomeKernel {
  memory: WebAssembly.Memory;
  input_ptr(bytes: number): number;
  biome_layout?(seed: number, ng: number, mode: number): number;
  output_ptr(): number;
  output_len(): number;
}

export const BIOME_DIMENSIONS = { normal: 70, alternate: 64, height: 48 } as const;

// Wang cells cover ten world pixels. The last partial cell is discarded,
// so the material lattice repeats six pixels before the chunk map does.
export const PLANE_STRIDE = Math.floor(BIOME_DIMENSIONS.height * 512 / 10) * 10;

export function getWorldSize(isNGP: boolean, gameMode = 'normal') {
  return isNGP || gameMode === 'nightmare' ? BIOME_DIMENSIONS.alternate : BIOME_DIMENSIONS.normal;
}

export function getWorldCenter(isNGP: boolean, gameMode = 'normal') {
  return getWorldSize(isNGP, gameMode) / 2;
}

export const ORB_NAMES = [
  'Pyramid', 'Floating Island', 'Vault', 'Pyramid (Inside)', 'Hell',
  'Snowcave', 'Desert', 'Nuke', 'Orb 1', 'Orb 2', 'Orb 3',
] as const;

export interface BiomeLayout {
  pixels: Uint32Array;
  heavenPixels: Uint32Array;
  hellPixels: Uint32Array;
  orbs: Array<{
    x: number;
    y: number;
    name: typeof ORB_NAMES[number];
    type: 'item';
    item: 'orb';
    biome: 'orb_room';
  }>;
}

const littleEndian = new Uint8Array(Uint32Array.of(1).buffer)[0] === 1;
const uint32 = (value: number) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

/**
 * Accepts the decoded RGBA8 template after the map's gamma correction.
 * For Nightmare with a positive NG level, the two forks differ in the order
 * of clamping cave Y coordinates. Use the same fork as the rest of the map.
 * Undefined leaves control with the local TypeScript painter.
 */
export function generateBiomeLayout(
  seed: number, ngPlus: number, gameMode: string,
  base: Uint8Array | Uint8ClampedArray, fullPixels: boolean,
  kernel: BiomeKernel | undefined,
): BiomeLayout | undefined {
  if (!kernel?.biome_layout || !littleEndian || !uint32(seed) || !uint32(ngPlus) ||
      (gameMode !== 'normal' && gameMode !== 'nightmare') || typeof fullPixels !== 'boolean' ||
      !(base instanceof Uint8Array || base instanceof Uint8ClampedArray)) return;

  const mode = gameMode === 'normal' ? 0 : fullPixels ? 2 : 1;
  const plain = mode === 0 && ngPlus === 0;
  const width = plain ? BIOME_DIMENSIONS.normal : BIOME_DIMENSIONS.alternate;
  const cells = width * BIOME_DIMENSIONS.height;
  const orbs = ngPlus ? ORB_NAMES.length : plain ? 0 : 7;
  const words = 3 * cells + orbs;
  if (base.byteLength !== cells * 4) return;

  try {
    const input = kernel.input_ptr(base.byteLength);
    if (!Number.isInteger(input) || input <= 0 || input + base.byteLength > kernel.memory.buffer.byteLength) return;
    new Uint8Array(kernel.memory.buffer, input, base.byteLength).set(base);
    if (kernel.biome_layout(seed, ngPlus, mode) !== 1 || kernel.output_len() !== words * 4) return;
    const ptr = kernel.output_ptr();
    if (!Number.isInteger(ptr) || ptr <= 0 || ptr % 4 || ptr + words * 4 > kernel.memory.buffer.byteLength) return;
    const result = new Uint32Array(kernel.memory.buffer, ptr, words);
    const positions: BiomeLayout['orbs'] = [];
    for (let i = 0; i < orbs; i++) {
      const packed = result[3 * cells + i];
      const x = packed & 0xffff, y = packed >>> 16;
      if (x >= width || y >= BIOME_DIMENSIONS.height) return;
      positions.push({ x, y, name: ORB_NAMES[i], type: 'item', item: 'orb', biome: 'orb_room' });
    }
    return {
      pixels: result.slice(0, cells),
      heavenPixels: result.slice(cells, cells * 2),
      hellPixels: result.slice(cells * 2, cells * 3),
      orbs: positions,
    };
  } catch {
    // Kernel traps, detached buffers and allocation failures are recoverable.
    return;
  }
}

export function copyBiomeTemplate(base: Uint8Array | Uint8ClampedArray, width: 64 | 70): Uint32Array {
  const size = width * BIOME_DIMENSIONS.height;
  if (base.byteLength !== 4 * size || base.length !== base.byteLength)
    throw new RangeError('Invalid biome template');
  const pixels = new Uint32Array(size);
  for (let i = 0, j = 0; i < size; i++, j += 4)
    pixels[i] = 0xff000000 | base[j] << 16 | base[j + 1] << 8 | base[j + 2];
  return pixels;
}

/** The Hell orb can land on the last row. Repeat the finished rows only. */
export function finishBiomeLayout(pixels: Uint32Array, orbs: BiomeLayout['orbs']): BiomeLayout {
  const size = pixels.length, width = size / BIOME_DIMENSIONS.height;
  const heavenPixels = new Uint32Array(size);
  const hellPixels = new Uint32Array(size);
  const first = pixels.subarray(0, width);
  const last = pixels.subarray(size - width);
  for (let offset = 0; offset < size; offset += width) {
    heavenPixels.set(first, offset);
    hellPixels.set(last, offset);
  }
  return { pixels, heavenPixels, hellPixels, orbs };
}

/** Normal mode has no randomized placement. Keep this path available even
 * when a browser blocks WebAssembly or the first compilation is still busy. */
export function regularBiomeLayout(base: Uint8Array | Uint8ClampedArray): BiomeLayout {
  return finishBiomeLayout(copyBiomeTemplate(base, BIOME_DIMENSIONS.normal), []);
}
