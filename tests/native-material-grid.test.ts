import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { buildEngineLattice } from '../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';
import { buildIndexedMaterialGrid } from '../src/telescope/material-grid';
import { encodeMaterialRuns, materialPairTexture } from '../src/telescope/terrain-upload-codec';
import type { WorldMaterialLattice } from '../src/telescope/world-material-sampler';

const kernel = instantiateWorldKernel(Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer);
const bytes = (view: ArrayBufferView) => Buffer.from(view.buffer, view.byteOffset, view.byteLength);
const hash = (view: ArrayBufferView) => createHash('sha256').update(bytes(view)).digest('hex');

async function compare(lattice: WorldMaterialLattice) {
  const { cov, mat, chunkCovered, GW } = lattice;
  const source = [cov, mat, chunkCovered].map(hash);
  const encoded = encodeMaterialRuns(cov, mat)!;
  const pairs = materialPairTexture(encoded, cov.length, GW)!;
  const api = await kernel;
  const result = buildIndexedMaterialGrid(lattice, api);
  if (!result) throw Error('Kernel rejected a supported material grid');
  // A second worker call must not overwrite pending transfers or cache writes.
  api.input_ptr(32);
  api.material_grid(0, 0, 0);
  expect([cov, mat, chunkCovered].map(hash)).toEqual(source);
  expect(result.pairs.width).toBe(pairs.width);
  expect(result.pairs.height).toBe(pairs.height);
  expect(result.pairs.indices.constructor).toBe(pairs.indices.constructor);
  for (const key of ['coverage', 'materials', 'runs'] as const)
    expect(bytes(result.encoded[key]).equals(bytes(encoded[key])), key).toBe(true);
  for (const key of ['data', 'indices'] as const)
    expect(bytes(result.pairs[key]).equals(bytes(pairs[key])), key).toBe(true);
}

it('produces the same cache bytes, coverage words, palette and GPU indices for a complete Regular seed', async () => {
  const { layers, GENERATOR_CONFIG, W, H } = await generate({ seed: 786433191 });
  await compare(buildEngineLattice(layers, GENERATOR_CONFIG, W, H));
}, 20000);

function fixture(width = 7, height = 9) {
  const GW = Math.trunc(width * 512 / 10), GH = Math.trunc(height * 512 / 10);
  const raw = new Uint32Array(GW * GH + 2).subarray(1, -1);
  const mat = new Uint16Array(raw.length + 2).subarray(1, -1);
  return { raw, GW, GH, cov: new Float32Array(raw.buffer, raw.byteOffset, raw.length),
    mat, chunkCovered: new Uint8Array(width * height) };
}

it('keeps exact run splits, float bits, stripe order and hash collisions across sparse rows', async () => {
  const lattice = fixture();
  const { GW, GH, raw, mat, chunkCovered } = lattice;
  chunkCovered.fill(1, 0, 7);
  chunkCovered[4 * 7] = chunkCovered[4 * 7 + 5] = chunkCovered[8 * 7 + 6] = 1;
  raw.fill(0x3f800000, 0, 2 * GW + 33);
  for (let i = 1; i < 120; i++) raw[3 * GW + i] = mat[3 * GW + i] = i;
  raw.set([0x80000000, 0x7fa12345, 0xffc54321, 1, 0x7f800000], 206 * GW + 257);
  mat.fill(65535, 206 * GW + 257, 206 * GW + 301);
  raw[GW * GH - 1] = 0x80000000;
  await compare(lattice);
});

it('falls back on unknown padding, inconsistent inputs, noisy data and stripe overflow', async () => {
  const api = await kernel;
  const lattice = fixture();
  const { GW, raw, mat, chunkCovered } = lattice;
  chunkCovered[0] = 1;
  raw[GW - 1] = 0x80000000;
  expect(buildIndexedMaterialGrid(lattice, api)).toBeUndefined();
  raw[GW - 1] = 0;
  mat[GW - 1] = 9;
  expect(buildIndexedMaterialGrid(lattice, api)).toBeUndefined();
  mat[GW - 1] = 0;
  expect(buildIndexedMaterialGrid({ ...lattice, GW: GW + 1 }, api)).toBeUndefined();
  expect(buildIndexedMaterialGrid({ ...lattice, mat: mat.subarray(1) }, api)).toBeUndefined();
  chunkCovered.fill(1);
  for (let i = 0; i < 256; i++) mat[GW * (i >> 3) + (i & 7)] = i + 1;
  expect(buildIndexedMaterialGrid(lattice, api)).toBeUndefined();
  for (let i = 0; i < mat.length; i++) mat[i] = i & 1;
  expect(buildIndexedMaterialGrid(lattice, api)).toBeUndefined();
  mat.fill(0);
  await compare(lattice);
});
