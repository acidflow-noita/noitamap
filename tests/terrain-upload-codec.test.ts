import { expect, it } from 'vitest';
import { decodeMaterialRuns, decodeTextureWords, encodeMaterialRuns, encodeTextureWords, materialPairTexture } from '../src/telescope/terrain-upload-codec';

it.each([32, 28])('keeps all pair bits when a run crosses an eight-column stripe or a %i-cell row', columns => {
  const cells = columns * 1024;
  const coverage = new Uint32Array(cells), materials = new Uint16Array(cells);
  // Different local palettes, including a negative zero, NaN payload and
  // repeated material-only entries. The second width has a partial stripe.
  for (let n = 0; n < 768; n++) {
    const i = n * 33;
    coverage.fill(n % 3 ? 0x80000000 : 0x7fa12345, i, i + 31);
    materials.fill((n % 115) + 1, i, i + 31);
    materials[i + 31] = 65535;
  }
  const runs = encodeMaterialRuns(new Float32Array(coverage.buffer), materials)!;
  const packed = materialPairTexture(runs, cells, columns)!;
  expect(packed.indices).toBeInstanceOf(Uint8Array);
  expect(packed.width).toBe(256);
  expect(packed.height).toBe(2 * Math.ceil(columns / 8));
  const raw = new Uint32Array(packed.data.buffer);
  for (let i = 0; i < cells; i++) {
    const at = Math.floor((i % columns) / 8) * 512 + packed.indices[i];
    if (raw[at] !== coverage[i] || packed.data[at + 256] !== materials[i])
      throw Error('Wrong material at ' + i);
  }
});

it('uses the lossless whole-world table if a stripe exceeds 255 nonempty pairs', () => {
  const cells = 32768, coverage = new Float32Array(cells), materials = new Uint16Array(cells);
  for (let i = 0; i < 256; i++) materials[i] = i + 1;
  const runs = encodeMaterialRuns(coverage, materials)!;
  const packed = materialPairTexture(runs, cells, 8)!;
  expect(packed.indices).toBeInstanceOf(Uint16Array);
  expect(packed.height).toBe(2);
  for (let i = 0; i < 257; i++) expect(packed.data[packed.width + packed.indices[i]]).toBe(materials[i]);
});

it('keeps exact material pairs across both run limits, collisions and unaligned views', () => {
  const raw = new Uint32Array(100007).subarray(1, -1);
  const mat = new Uint16Array(raw.length + 3).subarray(1, -2);
  raw.fill(0x3f800000, 32768, 32768 + 33);
  raw.set([0x80000000, 0x7fa12345, 0xffc54321, 1, 0x7f800000], 70000);
  mat.fill(65535, 70000, 70032);
  // Identical initial hash slots for different (coverage bits, material) pairs.
  for (let i = 1; i < 128; i++) raw[80000 + i] = mat[80000 + i] = i;
  const cov = new Float32Array(raw.buffer, raw.byteOffset, raw.length);
  const encoded = encodeMaterialRuns(cov, mat)!;
  expect(encoded.runs.length).toBeLessThan(180);
  const restored = decodeMaterialRuns(structuredClone(encoded), raw.length)!;
  expect(Buffer.from(restored.cov.buffer).equals(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength))).toBe(true);
  expect(Buffer.from(restored.mat.buffer).equals(Buffer.from(mat.buffer, mat.byteOffset, mat.byteLength))).toBe(true);
  const pairs = materialPairTexture(encoded, raw.length)!;
  const texture = new Uint32Array(pairs.data.buffer);
  for (let i = 0; i < raw.length; ++i) {
    const slot = pairs.indices[i];
    if (texture[slot] !== raw[i] || pairs.data[pairs.width + slot] !== mat[i])
      throw Error('Wrong material texture at ' + i);
  }
  expect(pairs.indices.byteLength + texture.byteLength).toBeLessThan((mat.byteLength + cov.byteLength) / 2);
  expect(materialPairTexture(encoded, raw.length + 1)).toBeUndefined();
  expect(materialPairTexture(encoded, 1e9)).toBeUndefined();
});

it('declines noisy, mismatched, exhausted or malformed dictionaries', () => {
  const cov = new Float32Array(32768), mat = new Uint16Array(cov.length);
  const record = encodeMaterialRuns(cov, mat)!;
  expect(encodeMaterialRuns(cov, mat.slice(1))).toBeUndefined();
  expect(decodeMaterialRuns(record, 1e9)).toBeUndefined();
  expect(decodeMaterialRuns(record, cov.length - 1)).toBeUndefined();
  expect(decodeMaterialRuns(record, cov.length + 1)).toBeUndefined();
  expect(decodeMaterialRuns({ ...record, runs: new Uint16Array([0]) }, 1)).toBeUndefined();
  expect(decodeMaterialRuns({ ...record, materials: record.materials.slice(1) }, mat.length)).toBeUndefined();
  expect(decodeMaterialRuns({ ...record, coverage: record.coverage.slice(1) }, mat.length)).toBeUndefined();
  for (let i = 0; i < mat.length; i++) mat[i] = (i >>> 4) + 1;
  expect(encodeMaterialRuns(cov, mat)).toBeUndefined();
  for (let i = 0; i < mat.length; i++) mat[i] = i & 1;
  expect(encodeMaterialRuns(cov, mat)).toBeUndefined();
});

it('restores texture words with long zero and literal runs, including all floating-point payloads', () => {
  const words = new Uint32Array(230002).subarray(1, -1);
  words.fill(0x80000000, 70000, 140000);
  words.set([0xffc12345, 0x7fa12345, 1], words.length - 3);
  for (const data of [new Uint8Array(words.buffer, words.byteOffset, words.byteLength),
    new Float32Array(words.buffer, words.byteOffset, words.length)]) {
    const packed = encodeTextureWords(data)!;
    expect(packed.length).toBeLessThan(70100);
    const restored = decodeTextureWords(structuredClone(packed), words.length)!;
    expect(Buffer.from(restored.buffer).equals(Buffer.from(words.buffer, words.byteOffset, words.byteLength))).toBe(true);
  }
  expect(encodeTextureWords(new Uint8Array(32).fill(1))).toBeUndefined();
  expect(encodeTextureWords(new Uint8Array(33).subarray(1))).toBeUndefined();
  expect(encodeTextureWords(new Uint8Array(33))).toBeUndefined();
  for (const packet of [[0], [1], [0x200000], [0x100001, 11], [0x80000], [0x100002, 1]])
    expect(decodeTextureWords(new Uint32Array(packet), 16)).toBeUndefined();
  expect(decodeTextureWords(new Uint32Array([0x10000]), 1e9)).toBeUndefined();
});
