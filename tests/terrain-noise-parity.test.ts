import { expect, it } from 'vitest';
import { resolve } from 'node:path';
import { terrainShaderBitsPlugin } from '../build_scripts/vite-terrain-shaders';
import * as edge from '../lib/noita-telescope-vm/js/engine_resolve/simplex_noise.js';
import * as perlin from '../lib/noita-telescope-vm/js/engine_resolve/perlin_noise.js';
import * as carve from '../lib/noita-telescope-vm/js/engine_resolve/carve_noise.js';
import * as wobble from '../lib/noita-telescope-vm/js/engine_resolve/chunk_wobble.js';
import * as material from '../src/worldgen/terrain/material-noise';
import * as simplex from '../src/worldgen/terrain/simplex';
import * as cells from '../src/worldgen/terrain/chunk-wobble';

type Sample = (x: number, y: number, density: number) => number;
it('redirects only the reviewed resolver paths including relative worker imports', () => {
  const full = resolve('lib/noita-telescope-vm/js');
  const plugin = terrainShaderBitsPlugin(full) as any;
  for (const [name, target] of Object.entries({
    simplex_noise: 'simplex', carve_noise: 'material-noise', perlin_noise: 'material-noise',
    chunk_wobble: 'chunk-wobble', bitmap_caves: 'bitmap-caves',
  })) {
    const id = 'engine_resolve/' + name + '.js';
    const result = resolve('src/worldgen/terrain', target + '.ts').replaceAll('\\', '/');
    expect(plugin.resolveId('noita-telescope-full-pixels/' + id)).toBe(result);
    expect(plugin.resolveId(resolve(full, id))).toBe(result);
    expect(plugin.resolveId('./' + name + '.js', resolve(full, 'engine_resolve/topo0_resolve.js'))).toBe(result);
    expect(plugin.resolveId('../../lib/noita-telescope-vm/js/' + id, resolve('src/telescope/input.ts'))).toBe(result);
    expect(plugin.resolveId('noita-telescope/' + id)).toBeUndefined();
    expect(plugin.resolveId(resolve('lib/noita-telescope/js', id))).toBeUndefined();
    expect(plugin.resolveId(resolve(full, id) + '?raw')).toBeUndefined();
  }
});

const probes: [Sample, Sample][] = [
  [edge.ComputeMagicValueFromDoubles, simplex.ComputeMagicValueFromDoubles],
  [edge.SimplexNoise1234, simplex.SimplexNoise1234],
  [carve.carveSimplex2D, material.carveSimplex2D],
  [perlin.perlin2D, material.perlin2D],
  [perlin.valueNoisePerlinPerm2D, material.valueNoisePerlinPerm2D],
  [carve.carveValueNoise2D, material.carveValueNoise2D],
  [carve.carveValueNoiseSmooth2D, material.carveValueNoiseSmooth2D],
  [carve.carveDensity, material.carveDensity],
  [carve.carveDensityType3, material.carveDensityType3],
];

it('preserves exact double and float noise including signed zeros, wrap points and fractional coordinates', () => {
  const edges = [-53760, -7168, -512, -256, -1, -.5, -0, 0, .03125, 1, 255, 256, 511, 512, 1024, 65535];
  const points = edges.flatMap(x => edges.map(y => [x, y]));
  for (let i = 0; i < 16384; i++) {
    const x = (Math.imul(i + 31, 0x1f321f45) % 65536) / 3.7;
    const y = (Math.imul(i, 0x6c078965) % 16384) / 1.3;
    points.push([x, y], [x + .125, y - .25]);
  }
  for (const [prior, sample] of probes) {
    for (let i = 0; i < points.length; i++) {
      const [x, y] = points[i], density = Math.fround(.85 + (i % 51) * .005);
      const actual = sample(x, y, density), expected = prior(x, y, density);
      if (!Object.is(actual, expected)) expect(actual, prior.name + ' at ' + x + ', ' + y).toBe(expected);
    }
  }
});

it('preserves the first differing neighbor, column drift and resolved coordinates in a reusable cell', () => {
  const at = [-1, -.01, 0, 1, 41, 42, 43, 470, 471, 510, 511, 511.9];
  const current = {}, expected = {};
  for (const width of [64, 70]) for (const step of [1, 2, 5]) {
    const map = { w: width, colorAt: (x: number, y: number) => (Math.floor(x / step) * 71 + Math.floor(y / step)) % 29 };
    for (const cx of [-width, -1, 0, 1, 2, 11, width - 1, width, width + 1]) for (const cy of [-5, -1, 0, 1, 20, 46, 47, 48, 52]) {
      expect(cells.cellColorAt(map, cx, cy)).toBe(wobble.cellColorAt(map, cx, cy));
      for (const dx of at) for (const dy of at) {
        const wx = cx * 512 + dx - width * 256, wy = cy * 512 + dy - 7168;
        const enabled = (color: number) => color % 3 !== 0;
        const a = cells.resolveCellFull(map, wx, wy, enabled, current);
        const b = wobble.resolveCellFull(map, wx, wy, enabled, expected) as typeof a;
        if (a !== current || a.cx !== b.cx || a.cy !== b.cy || a.color !== b.color || a.origColor !== b.origColor)
          throw Error('Changed cell at ' + JSON.stringify({ wx, wy, width, step, a, b }));
      }
    }
  }
});
