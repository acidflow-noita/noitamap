import { edgeLatticeWindow } from '../src/telescope/native-edge-patch';
import { encodeMaterialRuns, materialPairTexture } from '../src/telescope/terrain-upload-codec';
import { expect, it, vi } from 'vitest';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { createMaterialField } from '../lib/noita-telescope-vm/js/engine_resolve/material_field.js';
import { CoverGrid, K, setTopo2WorldOffX } from '../lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js';
import { createPlaneMaterialField, verticalMaterialSampler } from '../src/telescope/plane-material-field';
import { WORLD_HEIGHT } from '../src/telescope/terrain-policy';
import type { TileLayer } from '../src/telescope/telescope-adapter';
import { createWorldGridSampler, createWorldMaterialSampler, type WorldMaterialLattice } from '../src/telescope/world-material-sampler';
import { MountainStampPlans, resolveMountainStamp, mountainStampWrites } from '../src/telescope/mountain-stamp-materials';
import { loadInstantSceneMasks } from '../src/telescope/instant-scene-masks';

vi.mock('noita-telescope-full-pixels/edge_decals.js', () => import('../lib/noita-telescope-vm/js/edge_decals.js'));
vi.mock('noita-telescope-full-pixels/generator_config.js', () => import('../lib/noita-telescope-vm/js/generator_config.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/lattice_builder.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/material_field.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/material_field.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/chunk_wobble.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/chunk_wobble.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/band_select.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/band_select.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/engine_data.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/engine_data.js'));
vi.mock('noita-telescope-full-pixels/engine_resolve/topo2_resolve.js', () => import('../lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js'));

function region(minX: number, colors: number[], explicitClaims: boolean) {
  const width = 155, mapH = 104, minY = 14;
  const buffer = new Uint8Array(width * (mapH + 4) * 3);
  for (let y = 0; y < mapH; y++) for (let x = 0; x < width; x++) {
    const rgb = colors[(x + 3 * y) % colors.length], i = ((y + 4) * width + x) * 3;
    buffer[i] = rgb >>> 16; buffer[i + 1] = rgb >>> 8; buffer[i + 2] = rgb;
  }
  return { biomeName: 'coalmine', buffer, width, mapH, minX, minY, w: 3 * 512, h: 2 * 512,
    validChunks: explicitClaims ? new Set([minX + ',14', (minX + 2) + ',14']) : undefined };
}

it("samples the same Wang row 24,570 pixels apart across vertical worlds", () => {
  const rows: number[] = [];
  const grid = { cval: () => 0, mval: (_x: number, y: number) => {
    rows.push(((y % 2457) + 2457) % 2457);
    return 0;
  } };
  const materialAt = verticalMaterialSampler(grid, () => GENERATOR_CONFIG.the_end.color & 0xffffff, 64);
  for (const y of [4100, 28670, -20470]) {
    rows.length = 0;
    materialAt(-200, y);
    expect(rows[0]).toBe(1127);
  }
});

it('preserves native materials through uniform interiors, their borders and wrapped lattice cells', () => {
  const width = 64, GW = 97, GH = 47;
  const cov = new Float32Array(GW * GH), mat = new Uint16Array(GW * GH);
  for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
    cov[y * GW + x] = x < 34 ? 0 : x === 34 ? 0.5 : 1;
    mat[y * GW + x] = x > 66 && y < 34 ? 5 : 0;
  }
  const color = GENERATOR_CONFIG.the_end.color & 0xffffff;
  const grid = new CoverGrid(GW, GH, cov, mat);
  const reference = verticalMaterialSampler(grid, () => color, width);
  const optimized = createPlaneMaterialField({GW, GH, cov, mat}, new Uint32Array(width * 48).fill(color), width);
  const previous = K.worldOffX;
  setTopo2WorldOffX(width * 256);
  try {
    for (const y of [-30000, -7169, -7168, -7001, -6831, -6800, 24640])
      for (let x = -width * 256 - 50; x < -width * 256 + 1040; x += 3)
        expect(optimized(x, y, color)).toBe(reference(x, y, color));
  } finally { setTopo2WorldOffX(previous); }
});

it('reads mountain density from color channels, preserving exact materials, forced air and unwritten cells', () => {
  const world = { worldSize: 70, tileLayers: [], biomeData: { pixels: new Uint32Array(70 * 48).fill(0xffd57917) } };
  const source = { width: 6, height: 1, data: Uint8Array.of(
    198, 198, 197, 255, 99, 99, 99, 255, 254, 254, 255, 255,
    0, 0, 66, 255, 255, 255, 255, 1, 255, 255, 255, 0,
  ) };
  const origin = { x: 1505, y: 45 }, clip = { ...origin, width: 6, height: 1 };
  const resolved = resolveMountainStamp(world, source, origin, clip);
  expect([...resolved.slice(0, 16)]).toEqual([
    82, 79, 45, 255, 0, 0, 0, 0, 254, 254, 255, 255, 0, 0, 66, 255,
  ]);
  expect([resolved[19], resolved[23]]).toEqual([255, 0]);
  expect(mountainStampWrites(0x636363)).toBe(false);
  expect(mountainStampWrites(0xff807f)).toBe(false);
  expect(mountainStampWrites(0xff7f80)).toBe(true);
  expect(mountainStampWrites(0x36311e)).toBe(true);
});

it('samples the seeded Wang material for density pixels only and clips at the original stamp position', () => {
  const world = { worldSize: 8, tileLayers: [region(3, [0xebcd01], false)] as unknown as TileLayer[],
    biomeData: { pixels: new Uint32Array(8 * 48).fill(0xffd57917) } };
  const data = Uint8Array.of(210, 209, 210, 255, 210, 209, 210, 255, 82, 79, 45, 255);
  const origin = { x: 28, y: 40 };
  const pixels = resolveMountainStamp(world, { data, width: 3, height: 1 }, origin, { x: 29, y: 40, width: 2, height: 1 });
  expect([...pixels]).toEqual([0, 0, 0, 0, 235, 205, 1, 255, 82, 79, 45, 255]);
});

it('leaves dark template cells open when reserving the captured part of the mountain', async () => {
  const imgElement = Uint8Array.of(99, 99, 99, 255, 254, 254, 255, 255, 0, 0, 66, 255, 0, 0, 0, 0);
  const [mask] = await loadInstantSceneMasks([{ key: 'mountain/right_stub', x: 0, y: 0 }],
    async () => ({ width: 2, height: 2, imgElement }));
  expect([...mask.bits]).toEqual([2]);
  expect([...mask.airBits!]).toEqual([4]);
});

it('reuses stamp geometry across seeds while sampling the current materials in every world', () => {
  const source = { width: 96, height: 72, data: new Uint8Array(96 * 72 * 4) };
  const colors = [0x000042, 0x999999, 0xd2d1d2, 0x333333, 0xfedbec, 0x524f2d, 0, 0xeeeeee];
  for (let p = 0; p < source.data.length / 4; ++p) {
    const rgb = colors[p % colors.length];
    source.data.set([rgb >> 16, rgb >> 8, rgb, p % 13 === 0 ? 0 : 255], p * 4);
  }
  const plans = new MountainStampPlans();
  const variants = new Set<string>();
  for (const colors of [[0xebcd01], [0x000042], [0x524f2d], [0, 0x36311e], [0xebcd01]]) {
    const world = { worldSize: 8, tileLayers: [region(3, colors, false)] as unknown as TileLayer[],
      biomeData: { pixels: new Uint32Array(8 * 48).fill(0xffd57917) } };
    for (const pw of [-1, 0, 1]) {
      const origin = { x: pw * 4096 - 24, y: 39 };
      const crop = { x: origin.x + 4, y: 40, width: 85, height: 60 };
      const expected = resolveMountainStamp(world, source, origin, crop);
      const got = plans.resolve(world, source, 'segment', origin, crop);
      const matches = (pixels: Uint8ClampedArray) => Buffer.from(expected).equals(Buffer.from(pixels));
      expect(matches(got)).toBe(true);
      if (!pw) variants.add(Buffer.from(got).toString('base64'));
      got.fill(9);
      expect(matches(plans.resolve(world, source, 'segment', origin, crop))).toBe(true);
      const tiny = new MountainStampPlans(24);
      expect(matches(tiny.resolve(world, source, 'segment', origin, crop))).toBe(true);
      expect(tiny.bytes).toBe(0);
    }
  }
  expect(variants.size).toBeGreaterThan(1);
  expect(plans.bytes).toBeGreaterThan(0);
  expect(plans.bytes).toBeLessThan(128 * 1024);
});

it('copies exact coverage bits and material IDs when one edge patch wraps across several short rows', () => {
  const GW = 28, GH = 1024, chunkCovered = Uint8Array.of(1);
  const words = new Uint32Array(GW * GH), mat = new Uint16Array(words.length);
  for (let row = 0; row < GH; ++row) {
    words.fill(row % 2 ? 0x80000000 : 0x7fa12345, row * GW, row * GW + 19);
    mat.fill(row % 3 ? 65535 : 0, row * GW + 19, (row + 1) * GW);
  }
  const cov = new Float32Array(words.buffer);
  const runs = encodeMaterialRuns(cov, mat)!;
  const original = edgeLatticeWindow({ GW, GH, chunkCovered, cov, mat }, 64, -16500, -7168, 512, 128);
  expect(original.cols).toBeGreaterThan(2 * GW);
  for (const width of [GW, undefined]) {
    const pairs = materialPairTexture(runs, words.length, width)!;
    const patch = edgeLatticeWindow({ GW, GH, chunkCovered, pairs }, 64, -16500, -7168, 512, 128);
    expect(Buffer.from(patch.cov.buffer).equals(Buffer.from(original.cov.buffer))).toBe(true);
    expect(Buffer.from(patch.mat.buffer).equals(Buffer.from(original.mat.buffer))).toBe(true);
  }
});

it.each([8, 10])('samples the full Wang resolver across chunk and parallel-world boundaries on a %i-column map', worldSize => {
  const layers = [region(3, [0x000042, 0x103344, 0, 0x909090], false), region(4, [0xebcd01, 0, 0x36311e], true)];
  const biomeData = { pixels: new Uint32Array(worldSize * 48).fill(GENERATOR_CONFIG.coalmine.color) };
  biomeData.pixels.fill(0xff208080, 13 * worldSize, 14 * worldSize); // mountain surface above the Mines
  const seed = worldSize === 8 ? 786433191 : 453975114;
  const expected = createMaterialField(layers, biomeData, GENERATOR_CONFIG, worldSize, seed);
  const terrain = { tileLayers: layers as unknown as TileLayer[], biomeData, worldSize, seed };
  const sample = createWorldMaterialSampler(terrain);
  const worker = createWorldMaterialSampler(terrain, undefined, true);
  const restored = createWorldMaterialSampler(terrain, expected.lattice as WorldMaterialLattice);
  const lattice = expected.lattice as WorldMaterialLattice;
  const { GW, GH, cov, mat, chunkCovered } = lattice;
  const runs = encodeMaterialRuns(cov, mat)!;
  const palettes = [GW, undefined].map(columns => ({
    GW, GH, chunkCovered, pairs: materialPairTexture(runs, cov.length, columns)!,
  }));
  expect(palettes[0].pairs.indices).toBeInstanceOf(Uint8Array);
  expect(palettes[1].pairs.indices).toBeInstanceOf(Uint16Array);
  const indexed = palettes.map(grid => createWorldMaterialSampler(terrain, grid));
  const ids = new Set<number>();
  for (const pw of [-1, 0, 1]) for (const cx of [3, 4, 5, 6, 7]) {
    const origin = (pw * worldSize - worldSize / 2 + cx) * 512;
    for (const dx of [-3, 0, 1, 12, 60, 317, 508, 511]) for (const y of [-12, 0, 7, 47, 325, 510, 515]) {
      const id = sample(origin + dx, y);
      ids.add(id);
      expect(restored(origin + dx, y)).toBe(id);
      for (const read of indexed) expect(read(origin + dx, y)).toBe(id);
      expect(worker(origin + dx, y)).toBe(id);
      expect(id, `pw ${pw}, x ${origin + dx}, y ${y}`).toBe(expected.materialAt(origin + dx, y));
    }
  }
  for (const plane of [-1, 1]) {
    const row = plane < 0 ? 0 : 47;
    const repeated = new Uint32Array(worldSize * 48);
    for (let y = 0; y < 48; y++) repeated.set(biomeData.pixels.subarray(row * worldSize, (row + 1) * worldSize), y * worldSize);
    const native = createPlaneMaterialField(expected.lattice, repeated, worldSize);
    for (const x of [-worldSize * 512, -513, 10, 511, worldSize * 512 + 90]) for (const dy of [0, 12, 130, 513]) {
      const y = plane * WORLD_HEIGHT + dy;
      expect(sample(x, y), `plane ${plane}, x ${x}, y ${y}`).toBe(native(x, y));
      expect(worker(x, y)).toBe(native(x, y));
      for (const read of indexed) expect(read(x, y)).toBe(native(x, y));
    }
  }
  for (const [x, y] of [[-worldSize * 512 - 56, -40], [38, 8], [worldSize * 512 + 488, 474],
    [-33, -WORLD_HEIGHT], [worldSize * 512, WORLD_HEIGHT + 493]]) {
    const part = edgeLatticeWindow(lattice, worldSize, x, y, 128, 128);
    for (const grid of palettes) {
      const region = edgeLatticeWindow(grid, worldSize, x, y, 128, 128);
      expect(Buffer.from(region.cov.buffer).equals(Buffer.from(part.cov.buffer))).toBe(true);
      expect(Buffer.from(region.mat.buffer).equals(Buffer.from(part.mat.buffer))).toBe(true);
    }
    const index = (sx: number, sy: number) => (sy - part.top) * part.cols + sx - part.left;
    const limited = createWorldGridSampler({ seed, worldSize, biomeData }, {
      cval: (sx, sy) => part.cov[index(sx, sy)], mval: (sx, sy) => part.mat[index(sx, sy)],
    }, (cx, cy) => lattice.chunkCovered[cy * worldSize + cx], true);
    for (let py = y - 32; py < y + 160; py += 7) for (let px = x - 32; px < x + 160; px += 9)
      expect(limited(px, py)).toBe(restored(px, py));
  }
  expect(ids.has(-1)).toBe(true);
  expect(ids.has(0)).toBe(true);
  expect(ids.size).toBeGreaterThan(4);
});
