import { readFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import { WANG_PARAMS_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { edgeSamples } from '../src/telescope/edge-samples';
import { createEdgeMaterialReader, edgeLatticeWindow } from '../src/telescope/native-edge-patch';
import { createWorldMaterialSampler } from '../src/telescope/world-material-sampler';
import { instantiateWorldKernel, type WorldKernel } from '../src/telescope/world-kernel';

const loaded = readFile('src/telescope/worldgen.wasm').then(bytes => instantiateWorldKernel(Uint8Array.from(bytes).buffer));

function fixture(width: number, boundary = false) {
  const pixels = Uint32Array.from({ length: width * 48 }, (_, i) => boundary && i % 2 ? 0x006c42 : 0x0046ff);
  const field = { seed: 0xffffffff, worldSize: width, biomeData: { pixels } };
  const GW = 67, GH = 71;
  const ids = new Map<string, number>();
  WANG_PARAMS_BY_ID.forEach((params: number[], i: number) => ids.set(params.join(','), i + 1));
  const palette = [0, 1, ...ids.values()];
  const lattice = {
    GW, GH, chunkCovered: new Uint8Array(width * 48).fill(1),
    mat: Uint16Array.from({ length: GW * GH }, (_, i) => palette[(i * 7) % palette.length]),
    cov: Float32Array.from({ length: GW * GH }, (_, i) => [-1, 0, 1, 0.25, 0.5, 2 / 3, 1][i % 7]),
  };
  const scalar = createWorldMaterialSampler({ ...field, tileLayers: [] }, lattice, true);
  return { field, lattice, scalar };
}

it.each([64, 70])('keeps all material decisions for the %i-chunk world, including seams and vertical phases', async width => {
  const engine = await loaded;
  const { lattice, field, scalar } = fixture(width, true);
  const pitch = width * 512;
  const wanted = new Int16Array(32 * 32), actual = new Int16Array(wanted.length);
  for (const [x0, y0] of [[0, 0], [-pitch - 256, -256], [pitch, -24576], [-pitch, 24576], [pitch - 256, 17152]]) {
    const grid = edgeLatticeWindow(lattice, width, x0, y0, 256, 256);
    const batch = edgeSamples(grid, field, lattice.chunkCovered, scalar, engine)!;
    for (let y = y0 - 32; y <= y0 + 256; y += 32) for (let x = x0 - 32; x <= x0 + 256; x += 32) {
      expect(batch(actual, x, y)).toBe(true);
      for (let i = 0; i < wanted.length; i++) wanted[i] = scalar(x + (i & 31), y + (i >> 5));
      expect(Buffer.from(actual.buffer).equals(Buffer.from(wanted.buffer)), `${x},${y}`).toBe(true);
    }
  }
}, 15000);

it('shares halo blocks across adjacent patches and stops at a cancellation boundary', async () => {
  const engine = await loaded;
  const { field, lattice, scalar } = fixture(70);
  const read = createEdgeMaterialReader(scalar);
  const block = vi.fn();
  const render = async (x: number, active: boolean) => {
    const batch = edgeSamples(edgeLatticeWindow(lattice, 70, x, 0, 256, 256), field,
      lattice.chunkCovered, scalar, engine)!;
    const result = new Int16Array(320 * 320);
    await read(result, x - 32, -32, 320, 320, () => active, (data, x, y) => {
      block();
      return batch(data, x, y);
    });
    return result;
  };
  const first = await render(0, true);
  expect(block).toHaveBeenCalledTimes(100);
  await render(256, false);
  expect(block).toHaveBeenCalledTimes(100);
  const second = await render(256, true);
  expect(block).toHaveBeenCalledTimes(180);
  for (let row = 0; row < 320; ++row) {
    const start = row * 320;
    if (!Buffer.from(first.buffer, (start + 256) * 2, 128).equals(Buffer.from(second.buffer, start * 2, 128)))
      throw Error('Changed overlap row ' + row);
  }
  await render(0, true);
  expect(block).toHaveBeenCalledTimes(180);
});

it('retains the scalar fallback for unsupported, missing, failed and obsolete edge inputs', async () => {
  const engine = await loaded;
  const { field, lattice, scalar } = fixture(64);
  const grid = edgeLatticeWindow(lattice, 64, 0, 0, 256, 256);
  const read = (overrides: object) =>
    edgeSamples(grid, field, lattice.chunkCovered, scalar, { ...engine, ...overrides } as WorldKernel);
  const block = new Int16Array(1024);
  expect(read({ edge_samples: undefined })).toBeUndefined();
  expect(read({ input_ptr: () => 0 })).toBeUndefined();
  expect(read({ input_ptr: () => { throw Error('allocation'); } })).toBeUndefined();
  for (const patch of [{ edge_samples: () => 0 }, { edge_samples: () => { throw Error('trap'); } },
    { output_len: () => 4 }, { output_ptr: () => -1 }]) {
    expect(read(patch)!(block, 0, 0)).toBe(false);
  }
  const old = read({})!, next = read({})!;
  expect(old(block, 0, 0)).toBe(false);
  expect(next(block, 0, 0)).toBe(true);
  expect(next(block, -2048, 0)).toBe(false);
  expect(next(block, 1, 0)).toBe(false);
  expect(next(block, 0, 2 ** 32)).toBe(false);
  expect(next(new Int16Array(1), 0, 0)).toBe(false);
  expect(edgeSamples({ ...grid, mat: grid.mat.subarray(1) }, field, lattice.chunkCovered, scalar, engine)).toBeUndefined();
});

it.each([64, 70])('resolves deep procedural borders and uniform cell interiors on a %i-chunk pitch', async width => {
  const engine = await loaded;
  const { field, lattice } = fixture(width);
  // Liquid Cave against solid wall, including the wobbled corner.
  const pixels = field.biomeData.pixels;
  pixels.fill(0x89a04b);
  const center = width / 2;
  pixels.fill(0x3d3d3d, 16 * width, 17 * width);
  pixels[15 * width + center + 1] = 0x3d3d3d;
  const largeWarp = WANG_PARAMS_BY_ID.findIndex((p: number[]) => p[0] > 1) + 1;
  for (let i = 0; i < lattice.mat.length; i++) {
    const chunk = Math.floor((i % lattice.GW) / 6) + Math.floor(i / lattice.GW / 6);
    lattice.mat[i] = [0, 6, largeWarp, 0][chunk % 4];
    lattice.cov[i] = chunk % 5 === 0 ? -1 : chunk % 3 === 0 ? 0 : 1;
  }
  const scalar = createWorldMaterialSampler({ ...field, tileLayers: [] }, lattice, true);
  const actual = new Int16Array(1024), wanted = new Int16Array(1024);
  for (const shift of [-width * 512, 0, width * 512]) {
    const x0 = shift + 256;
    const grid = edgeLatticeWindow(lattice, width, x0, 768, 256, 256);
    const reject = edgeSamples(grid, field, lattice.chunkCovered, scalar, { ...engine, edge_samples: () => 0 })!;
    expect(reject(actual, x0, 1024)).toBe(false);
    const batch = edgeSamples(grid, field, lattice.chunkCovered, scalar, engine)!;
    for (let y = 736; y <= 1024; y += 32) for (let x = x0 - 32; x <= x0 + 256; x += 32) {
      expect(batch(actual, x, y)).toBe(true);
      for (let i = 0; i < wanted.length; i++) wanted[i] = scalar(x + (i & 31), y + (i >> 5));
      expect(Buffer.from(actual.buffer).equals(Buffer.from(wanted.buffer)), `${x},${y}`).toBe(true);
    }
  }
});
