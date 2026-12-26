import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import {
  correctSurfaceMaterialField, correctSurfaceResolver, correctTerrainShaderBits, enableHills2MaterialField,
} from '../build_scripts/vite-terrain-shaders';
import { BIOME_ENGINE } from '../lib/noita-telescope-vm/js/engine_resolve/engine_data.js';
import { compileTerrainTables } from '../build_scripts/terrain-engine-data';

const directory = resolve(import.meta.dirname, '../lib/noita-telescope-vm/js');

function loadSurfaceModule(file: string, transform: (source: string) => string) {
  const path = resolve(directory, 'engine_resolve', file);
  const source = transform(readFileSync(path, 'utf8')).replace(
    /from '(\.[^']+)'/g, (_, relative) => `from '${new URL(relative, pathToFileURL(path)).href}'`,
  );
  return import(
    /* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
  );
}

it('reproduces the Hills2 height band from Noita’s surface-line instructions', async () => {
  const { surfaceLine, topo0Config, surfaceNoisePhase } =
    await loadSurfaceModule('topo0_resolve.js', correctSurfaceResolver);
  const params = topo0Config(BIOME_ENGINE.find(entry => entry.color === 0x33e311));
  const phase = surfaceNoisePhase(1244794027);
  expect(phase).toBe(67557.578125);
  // Original i386 EvalSurfaceLine (0x0087eaf0) and its noise callees,
  // sampled in isolation from noita.exe SHA-256 a0d9f9ca...d17d914.
  for (const [x, top, bottom] of [
    [-98304.5, -1019.4334354204118, 1022.2727438099304],
    [-6144.5, -1025.9713647656522, 1004.4421831666384],
    [0.5, -1022.963696676434, 1028.1356532572531],
    [32768, -1024.1873738540537, 1002.9810932622992],
  ]) {
    expect(surfaceLine(params, phase, x)).toEqual([top, bottom]);
  }
});

it('matches the captured rock and sand where the shallow mountain wall blends with the Mines', async () => {
  const { createMaterialField } = await loadSurfaceModule('material_field.js', correctSurfaceMaterialField);
  const width = 70;
  const pixels = new Uint32Array(width * 48).fill(0xe08080);
  pixels[14 * width + 37] = 0xd57917;
  const lattice = { GW: 1, GH: 1, cov: new Float32Array(1), mat: new Int16Array(1),
    chunkCovered: new Uint8Array(pixels.length) };
  const field = createMaterialField([], { pixels }, {}, width, 786433191, { lattice });
  // Native-resolution Regular capture. Rock = 8, sand = 5.
  expect(field.materialAt(1542, 312)).toBe(8);
  expect(field.materialAt(1571, 307)).toBe(5);
  expect(field.materialAt(-34273, 250)).toBe(5);
  expect(field.materialAt(-34274, 250)).toBe(8);
  expect(field.materialAt(37401, 311)).toBe(5);
  const shader = correctTerrainShaderBits(readFileSync(resolve(directory, 'gl/shaders.js'), 'utf8'));
  expect(shader).toContain('pmod(engSurfacePixel(w.x + u_centerPx), CHUNK)');
  expect(shader).toContain('fdiv(engSurfacePixel(w.x + u_centerPx), CHUNK)');
});

it('enables only Hills2 in the full-pixel table and gives its top the existing four-octave shader', () => {
  const source = readFileSync(resolve(directory, 'engine_resolve/engine_data.js'), 'utf8');
  const patched = enableHills2MaterialField(source);
  const table = JSON.parse(patched.match(/export const BIOME_ENGINE = (.+);/)![1]);
  expect(table).toEqual(BIOME_ENGINE.map(entry =>
    entry.color === 0x33e311 ? { ...entry, supported: true } : entry));
  const shader = correctTerrainShaderBits(readFileSync(resolve(directory, 'gl/shaders.js'), 'utf8'));
  expect(shader).toContain('botY = magicNoise(sx, botB * t0.w) * t1.y + botB;');
  expect(shader).toContain('edge == 2 ? engFbm4(sx, topB * t0.w, 5) : magicNoise(sx, topB * t0.w)');
});

it('emits all terrain tables with the original order, independent mutable rows and the Hills2 correction', async () => {
  const input = enableHills2MaterialField(readFileSync(resolve(directory, 'engine_resolve/engine_data.js'), 'utf8'));
  const source = compileTerrainTables(input);
  expect(source.length).toBeLessThan(input.length / 2);
  const data = await import(
    /* @vite-ignore */ 'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
  );
  const tables = [...input.matchAll(/^export const (\w+) = (.+);$/gm)];
  expect(Object.keys(data).sort()).toEqual(tables.map(match => match[1]).sort());
  const seen = new Set<object>();
  function visit(value: unknown) {
    if (value === null || typeof value !== 'object') return;
    if (seen.has(value)) throw new Error('Shared mutable terrain record');
    seen.add(value);
    Object.values(value).forEach(visit);
  }
  for (const [, name, json] of tables) {
    expect(JSON.stringify(data[name])).toBe(JSON.stringify(JSON.parse(json)));
    visit(data[name]);
  }
});

it('rejects executable statements, missing or duplicate exports and unsafe terrain records', () => {
  const source = readFileSync(resolve(directory, 'engine_resolve/engine_data.js'), 'utf8');
  expect(() => compileTerrainTables(source + '\nrun();')).toThrow(/exports/);
  expect(() => compileTerrainTables(source + '\nexport const BIOME_ENGINE = [1];')).toThrow(/exports/);
  expect(() => compileTerrainTables(source.replace(/^export const BIOME_ENGINE = .*;$/m, ''))).toThrow(/Missing/);
  for (const item of ['{"__proto__": {}}', '1e999', '-0']) {
    expect(() => compileTerrainTables(source.replace(/^export const BIOME_ENGINE = .*;$/m,
      `export const BIOME_ENGINE = [${item}];`))).toThrow(/Unsupported/);
  }
});
