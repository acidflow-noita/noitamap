import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { terrainShaderBitsPlugin } from '../build_scripts/vite-terrain-shaders';
import { BIOME_ENGINE, WANG_COLOR_TO_ID, MATERIAL_NAMES_BY_ID } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { buildEngineLattice as legacyLattice } from '../lib/noita-telescope-vm/js/engine_resolve/lattice_builder.js';
import * as legacyBands from '../lib/noita-telescope-vm/js/engine_resolve/band_select.js';
import * as legacyWang from '../lib/noita-telescope-vm/js/engine_resolve/topo2_resolve.js';
import { activateWorkerKernel } from '../src/telescope/world-kernel';
import type { MaterialTables } from '../src/telescope/compiled-material-grid';
import type { EngineBiome } from '../src/worldgen/terrain/engine-biomes';
import * as lattice from '../src/worldgen/terrain/material-lattice';
import * as surface from '../src/worldgen/terrain/surface-material';
import * as field from '../src/worldgen/terrain/material-field';
import * as bands from '../src/worldgen/terrain/material-bands';
import * as wang from '../src/worldgen/terrain/wang-lookup';
import { referenceResolvers } from './terrain-resolver-reference';

const prior = referenceResolvers();
it('includes each reference license verbatim in the distributed site', () => {
  const notice = (path: string) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trim();
  const text = notice(resolve(import.meta.dirname, '../public/licenses/noita-telescope.txt'));
  for (const fork of ['noita-telescope', 'noita-telescope-vm']) {
    expect(text).toContain(fork);
    expect(text).toContain(notice(resolve('lib', fork, 'LICENSE')));
  }
});

const biomes: EngineBiome[] = BIOME_ENGINE;
const seeds = [0, 1, 195331, 786433191, 0x7ffffffe, 0x7fffffff, 0xffffffff];
const points = [-53760, -35840, -17920, -16384, -7168, -512, -42, -1, -.5, -0, 0, .25, .5, 1, 41, 42, 379.5, 380, 380.5, 511, 512, 7168, 16384, 53760];
function exact(actual: unknown, expected: unknown, label: string, index: number) {
  if (!Object.is(actual, expected)) expect(actual, label + ' at ' + index).toEqual(expected);
}

it('links project resolvers in direct, relative and worker imports without redirecting custom forks', () => {
  const root = resolve('lib/noita-telescope-vm/js');
  const api = terrainShaderBitsPlugin(root) as any;
  for (const [source, target] of Object.entries({
    topo0_resolve: 'surface-material', topo2_resolve: 'wang-lookup', band_select: 'material-bands',
    material_field: 'material-field', lattice_builder: 'material-lattice',
  })) {
    const request = 'engine_resolve/' + source + '.js';
    const entry = resolve('src/worldgen/terrain', target + '.ts').replaceAll('\\', '/');
    expect(api.resolveId('noita-telescope-full-pixels/' + request)).toBe(entry);
    expect(api.resolveId(resolve(root, request))).toBe(entry);
    expect(api.resolveId('./' + source + '.js', resolve(root, 'engine_resolve/caller.js'))).toBe(entry);
    expect(api.resolveId('../../lib/noita-telescope-vm/js/' + request, resolve('src/telescope/input.ts'))).toBe(entry);
    expect(api.resolveId('noita-telescope/' + request)).toBeUndefined();
    expect(api.resolveId(resolve('lib/noita-telescope/js', request))).toBeUndefined();
    expect(api.resolveId(resolve(root, request) + '?raw')).toBeUndefined();
  }
  const tables: MaterialTables = lattice;
  expect(tables.COLOR_TO_ID.size).toBeGreaterThan(0);
});

it('matches every biome, material lookup, rare test and density boundary', () => {
  for (const biome of biomes) {
    expect(bands.engineBiomeForColor(biome.color | 0xff000000)).toBe(legacyBands.engineBiomeForColor(biome.color));
    const limits = [biome.setMin, biome.setMax, ...biome.bands.flatMap(rule => [rule.min, rule.max])];
    for (let i = 0; i < 512; i++) {
      const x = Math.imul(i + 1, 0x32a54e9) % 65000, y = Math.imul(i, 0x478c21a) % 16500;
      const density = i < limits.length ? limits[i] : Math.fround((i - 100) / 256);
      exact(bands.selectComponentForCell(biome, x, y, density),
        legacyBands.selectComponentForCell(biome, x, y, density), 'material band', i);
    }
  }
  for (let id = -1; id <= MATERIAL_NAMES_BY_ID.length; id++) {
    const name = legacyBands.materialNameForId(id);
    exact(bands.materialNameForId(id), name, 'material name', id);
    if (name) exact(bands.materialIdForName(name), legacyBands.materialIdForName(name), 'material id', id);
  }
  expect(bands.materialIdForName('__missing__')).toBe(-1);
});

function syntheticGrid(width: number) {
  const GW = 127, GH = 83;
  const cov = new Float32Array(GW * GH), mat = new Uint16Array(GW * GH);
  const chunkCovered = new Uint8Array(width * 48);
  for (let i = 0; i < cov.length; i++) {
    cov[i] = [-1, 0, 0, .125, .49999997, .5, .50000006, .875, 1, 1][(i ^ i >> 7) % 10];
    mat[i] = i % 7 < 4 ? i % 2 : i % 87;
  }
  for (let i = 0; i < chunkCovered.length; i++) chunkCovered[i] = i % 13 ? 1 : 0;
  return { GW, GH, cov, mat, chunkCovered };
}

it('preserves the Wang nearest-cell split even within float32 rounding distance of one half', () => {
  const bits = new Uint32Array(1), value = new Float32Array(bits.buffer);
  const grid = { mval: (x: number, y: number) => 9 + x + y * 4 };
  // Outside this range the distance to 0.5 exceeds 2^-18, much larger
  // than the <2^-20 accumulated smoothstep rounding error on [0, 1].
  for (let k = -256; k <= 256; k++) {
    bits[0] = 0x3f000000 + k;
    const u = value[0];
    expect(wang.wangLookup(grid, u, u)).toBe(legacyWang.wangLookup(grid, u, u));
    expect(wang.wangLookup(grid, u - 1, 1 - u)).toBe(legacyWang.wangLookup(grid, u - 1, 1 - u));
  }
});

it('preserves wrapped Wang lookups, warped coordinates and all hit statuses when reusing the same result', () => {
  expect(wang.K).toEqual(legacyWang.K);
  const { GW, GH, cov, mat } = syntheticGrid(70);
  const grid = new wang.CoverGrid(GW, GH, cov, mat);
  const legacy = new legacyWang.CoverGrid(GW, GH, cov, mat);
  const params = (id: number) => ({ scale: (id % 9) / 8, threshold: (id % 5) * .25, type: id % 3 });
  const hit = wang.newWangHit(), states = new Set<number>();
  for (let i = 0; i < 32768; i++) {
    const x = i < points.length ** 2 ? points[i % points.length] : (Math.imul(i, 0x1a32387) % 524288) / 4;
    const y = i < points.length ** 2 ? points[Math.floor(i / points.length)] : (Math.imul(i, 0x4187013) % 65536) / 4;
    const a = wang.resolvePixel(grid, x, y, params, hit);
    const b = legacyWang.resolvePixel(legacy, x, y, params);
    if (a !== hit || a.status !== b.status || a.mat !== b.mat || a.idx0 !== b.idx0 || !Object.is(a.cov, b.cov) ||
        !Object.is(a.density, b.density) || a.coord.some((v, j) => !Object.is(v, b.coord[j])) ||
        a.coord0.some((v, j) => !Object.is(v, b.coord0[j]))) expect(a).toEqual(b);
    states.add(a.status);
    exact(wang.sampleByType(grid, i % 3, x, y), legacyWang.sampleByType(legacy, i % 3, x, y), 'coverage', i);
    exact(wang.wangLookup(grid, x, y), legacyWang.wangLookup(legacy, x, y), 'Wang id', i);
  }
  expect(states).toEqual(new Set([1, 2, 3]));
  const first = wang.resolvePixel(grid, 2, 3, params), second = wang.resolvePixel(grid, 2, 3, params);
  expect(first).not.toBe(second);
  expect(first.coord).not.toBe(second.coord);
  expect(first.coord0).not.toBe(second.coord0);
});

it('distinguishes adjacent winter snow and air at the bitmap grid threshold', async () => {
  const { terrain } = await prior;
  const winter = biomes.find(b => b.color === 0xd6d8e3)!;
  expect(winter.t0.gridKey).toBe('$biome_winter');
  const worldSeed = 88888;
  for (const resolver of [terrain, surface]) {
    const cfg = resolver.topo0Config(winter), phase = resolver.surfaceNoisePhase(worldSeed);
    // The CPU resolver returns -1 when no band matched. The shader maps that to air.
    const ids = [-5878, -5877].map(x => resolver.resolveTopo0Pixel(winter, cfg, phase, x, 8546, { worldSeed }));
    expect(ids).toEqual([19, -1]);
  }
});

it('matches corrected surface heights, cave ratios, modifiers and material weights for all biome records', async () => {
  const { terrain } = await prior;
  expect(surface.K0).toEqual(terrain.K0);
  for (const seed of seeds) {
    const phase = surface.surfaceNoisePhase(seed);
    expect(phase).toBe(terrain.surfaceNoisePhase(seed));
    for (let index = 0; index < biomes.length; index++) {
      const biome = biomes[index], cfg = surface.topo0Config(biome);
      const reference = terrain.topo0Config(biome);
      const neighbor = biomes[(index + 31) % biomes.length];
      const a = surface.topo0Config(neighbor), b = terrain.topo0Config(neighbor);
      for (let i = 0; i < points.length; i++) {
        const x = points[i], y = points[(i * 7 + index) % points.length];
        const first = surface.surfaceLine(cfg, phase, x), second = terrain.surfaceLine(reference, phase, x);
        exact(first[0], second[0], 'top', i);
        exact(first[1], second[1], 'bottom', i);
        exact(surface.caveDepthRatio(cfg, phase, x, y, a, i * 2, a),
          terrain.caveDepthRatio(reference, phase, x, y, b, i * 2, b), 'depth', i);
        exact(surface.materialNoise(cfg, x, y, seed), terrain.materialNoise(reference, x, y, seed), 'inside noise', i);
        exact(surface.densityModifier(cfg, x, y, -8, seed), terrain.densityModifier(reference, x, y, -8, seed), 'modifier', i);
        if (biome.topo === 0 && biome.supported) {
          exact(surface.resolveTopo0Pixel(biome, cfg, phase, x, y, { worldSeed: seed, subX: i * 2, leftCfg: a }),
            terrain.resolveTopo0Pixel(biome, reference, phase, x, y, { worldSeed: seed, subX: i * 2, leftCfg: b }), 'surface pixel', i);
        }
      }
    }
  }
}, 15000);

it('retains each signed pixel of mixed material fields and negative world seams', async () => {
  const { materials } = await prior;
  const supported = biomes.filter(b => b.supported);
  for (const width of [64, 70]) {
    const grid = syntheticGrid(width), pixels = new Uint32Array(width * 48);
    for (let i = 0; i < pixels.length; i++) pixels[i] = supported[(i * 17) % supported.length].color;
    const a = field.createMaterialField([], { pixels }, {}, width, 195331, { lattice: grid });
    const b = materials.createMaterialField([], { pixels }, {}, width, 195331, { lattice: grid });
    expect(a.lattice).toBe(grid);
    expect(a.phase).toBe(b.phase);
    for (let i = 0; i < 65536; i++) {
      const x = (Math.imul(i, 0x14ce291) % 245760) / 4;
      const y = (Math.imul(i, 0x1b97603) % 98304) / 4;
      exact(a.materialAt(x, y), b.materialAt(x, y), 'material field', i);
    }
    for (const x of [-width * 256 - 512, -width * 256, 0, width * 256]) {
      const output = new Int16Array(91 * 64);
      expect(field.resolveMaterialRect(a, x - 44, -34, 91, 64, output)).toBe(output);
      const expected = materials.resolveMaterialRect(b, x - 44, -34, 91, 64);
      expect(Buffer.from(output.buffer).equals(Buffer.from(expected.buffer))).toBe(true);
    }
  }
});

it('decodes exact dense RGB, spawn and overlapping claims in both JS and Wasm', async () => {
  function makeLayer(minX: number, minY: number, seed: number): lattice.LatticeLayer {
    const width = 154, mapH = 155, buffer = new Uint8Array(width * (mapH + 4) * 3);
    for (let i = 0; i < buffer.length; i += 3) {
      const rgb = i % 7 === 0 ? WANG_COLOR_TO_ID[(i + seed) % WANG_COLOR_TO_ID.length][0] : i % 5 === 0 ? 0 : i * seed;
      buffer[i] = rgb >> 16;
      buffer[i + 1] = rgb >> 8;
      buffer[i + 2] = rgb;
    }
    return { biomeName: 'test', minX, minY, w: 1536, h: 1536, width, mapH, buffer };
  }
  const layers = [makeLayer(-1, 0, 77), makeLayer(2, 1, 17), makeLayer(0, 0, 31), makeLayer(4, 0, 11)];
  layers[1].validChunks = new Set(['2,1', '3,2', '3,3', '-1,0', '56,33']);
  layers[2].validChunks = new Set<string>();
  layers[3].chunkBasePos = { x: 4, y: 1 };
  const config = { test: { color: biomes[0].color } };
  const expected = legacyLattice(layers, config, 5, 4);
  function check() {
    const actual = lattice.buildEngineLattice(layers, config, 5, 4);
    for (const key of ['chunkCovered', 'cov', 'mat'] as const) {
      expect(Buffer.from(actual[key].buffer).equals(Buffer.from(expected[key].buffer))).toBe(true);
    }
  }
  check();
  activateWorkerKernel(await WebAssembly.compile(Uint8Array.from(readFileSync('src/telescope/worldgen.wasm'))));
  check();
});
