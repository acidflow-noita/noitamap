import { decodeTextureWords, encodeTextureWords } from './terrain-upload-codec';

const width = 1024, half = width * 512;
const one = 0x3f800000;
export type SeedTexture = { width: number; height: number; data: Float32Array };
export type StoredCaves = { version: 1; seed: number; words: Uint32Array };

let sines: Float32Array | undefined;
export function sineTable() {
  if (sines) return sines;
  // gl/engine_resources.js:buildSinHashTable. The shader amplifies errors
  // from native GPU sin(), so keep both explicit JS float32 roundings.
  const table = new Float32Array(half);
  for (let i = 0; i < half; i++) {
    const m = Math.fround(Math.fround(Math.sin(i - 262144)) * 43758.546875);
    table[i] = m - Math.floor(m);
  }
  return sines = table;
}

/** The first 512 rows are constant. The last 512 hold four 512x256
 * modifier grids, mostly 1.0. Store exact bit patterns of the exceptions
 * in the existing upload record and send an ordinary R32F texture to GL. */
export function packCaves(seed: number, texture: SeedTexture): StoredCaves | undefined {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff || texture.width !== width ||
      texture.height !== 1024 || !(texture.data instanceof Float32Array) || texture.data.length !== 2 * half) return;
  const bits = new Uint32Array(texture.data.buffer, texture.data.byteOffset + 4 * half, half);
  const values = new Uint32Array(half);
  for (let i = 0; i < half; i++) values[i] = bits[i] ^ one;
  const words = encodeTextureWords(new Uint8Array(values.buffer));
  if (words) return { version: 1, seed, words };
}

export function unpackCaves(seed: number, stored: StoredCaves | undefined): SeedTexture | undefined {
  if (stored?.version !== 1 || stored.seed !== seed) return;
  const bits = decodeTextureWords(stored.words, half);
  if (!bits) return;
  const data = new Float32Array(2 * half);
  data.set(sineTable());
  const target = new Uint32Array(data.buffer, 4 * half, half);
  for (let i = 0; i < half; i++) target[i] = bits[i] ^ one;
  return { width, height: 1024, data };
}
