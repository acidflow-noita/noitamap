import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { EDGE_SIGNS } from '../lib/noita-telescope-vm/js/edge_noise.js';
import { buildNoiseTable512 } from '../lib/noita-telescope-vm/js/gl/chunk_textures.js';
import { compactTerrainNoise, correctTerrainShaderBits, standaloneTerrainShaders, terrainModuleFilter } from '../build_scripts/vite-terrain-shaders';
import { precomputeNoiseLookups, precomputeNoiseTexture } from '../build_scripts/terrain-noise-lookup';
import { terrainNoiseTexels } from '../src/telescope/terrain-noise';

const root = resolve(import.meta.dirname, '../lib/noita-telescope-vm/js');
const source = (file: string) => readFileSync(resolve(root, 'gl', file), 'utf8');

it('preserves every pair of signed coefficients, the custom permutation and wrapped corners', () => {
  const table = buildNoiseTable512(), data = table.data;
  const texels = terrainNoiseTexels(table, EDGE_SIGNS);
  expect(texels.length).toBe(256 * 512 * 4);
  for (let y = 0; y <= 256; ++y) {
    for (let x = 0; x <= 256; ++x) {
      const i = ((y & 255) * 256 + (x & 255)) * 4;
      const m = (data[data[y] + x] % 12) * 4;
      const p = data[1024 + data[1024 + x] + y];
      if (texels[i] - 1 !== EDGE_SIGNS[m] || texels[i + 1] - 1 !== EDGE_SIGNS[m + 1] ||
        texels[i + 3] !== p) throw Error('Mismatch at ' + x + ',' + y);

      const g = data[512 + data[512 + y] + x] & 7;
      // Original scalar rule, with unequal weights to expose either swap.
      const u = g < 4 ? 1 : 16, v = g < 4 ? 16 : 1;
      const reference = ((g & 1) ? -u : u) + v * ((g & 2) ? -2 : 2);
      const j = 256 * 256 * 4 + i;
      const result = (texels[j] - 2) + (texels[j + 1] - 2) * 16;
      if (result !== reference) throw Error('Gradient mismatch at ' + x + ',' + y);
    }
  }
  expect(() => terrainNoiseTexels({ ...table, height: 2 }, EDGE_SIGNS)).toThrow();
  expect(() => terrainNoiseTexels(table, [])).toThrow();
});

it('keeps the prewarmed shader and both rendering paths on the same noise layout', () => {
  for (const name of ['shaders', 'textures']) expect(terrainModuleFilter.test('/js/gl/' + name + '.js')).toBe(true);
  const warm = compactTerrainNoise(standaloneTerrainShaders(root), true);
  const live = compactTerrainNoise(correctTerrainShaderBits(source('shaders.js')), true);
  const body = (code: string) => code.slice(code.indexOf('vec2 edgeGradient('), code.indexOf('float engOctaveNoise('));
  expect(body(live)).toContain('classicGradient(ivec2');
  expect(body(live)).toContain('customPermutation(Xp, Yp)');
  expect(body(live)).toBe(body(warm));
  const textures = source('textures.js');
  const upload = precomputeNoiseTexture(textures);
  expect(upload).toContain('gl.RGBA8UI, 256, 512');
  expect(upload.slice(upload.indexOf('export function createPermTexture'))).toBe(
    textures.slice(textures.indexOf('export function createPermTexture')).replace(/\r\n/g, '\n'));
  expect(() => precomputeNoiseTexture(textures.replace('gl.R8UI, table.width', 'gl.R8UI, 256'))).toThrow();
  expect(() => precomputeNoiseLookups(live)).toThrow();
});
