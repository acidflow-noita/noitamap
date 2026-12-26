/**
 * The three source permutations repeat after 256 values. Resolve the nested
 * lookups once when the renderer builds its immutable textures. Every entry
 * uses four bytes. Two 256-row bands share the original sampler. Reading
 * both weights directly avoids unpacking at every corner of every octave.
 */
export function terrainNoiseTexels(
  table: { width: number; height: number; data: Uint8Array },
  signs: readonly number[],
): Uint8Array {
  const { data } = table;
  if (table.width !== 512 || table.height !== 3 || data.length !== 1536 || signs.length !== 48)
    throw new Error('Unexpected terrain noise tables');
  const band = 256 * 256 * 4;
  const texels = new Uint8Array(band * 2);
  for (let y = 0, i = 0; y < 256; ++y) {
    const edge = data[y];
    const classic = 512 + data[512 + y];
    for (let x = 0; x < 256; ++x, i += 4) {
      // Upper band. R/G encode the signed edge coefficients biased by one.
      const m = (data[edge + x] % 12) * 4;
      texels[i] = signs[m] + 1;
      texels[i + 1] = signs[m + 1] + 1;
      // A stores the custom permutation. Here x is the inner index.
      texels[i + 3] = data[1024 + data[1024 + x] + y];
      // Lower band. R/G encode the classic simplex weights from -2 to +2.
      const c = data[classic + x] & 7;
      const u = c & 1 ? -1 : 1, v = c & 2 ? -2 : 2;
      texels[band + i] = (c < 4 ? u : v) + 2;
      texels[band + i + 1] = (c < 4 ? v : u) + 2;
    }
  }
  return texels;
}
