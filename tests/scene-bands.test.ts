import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { GENERATOR_CONFIG } from '../lib/noita-telescope-vm/js/generator_config.js';
import { computeMaterialNoiseDensity, engineBiomeForColor, selectComponentForCell }
  from '../lib/noita-telescope-vm/js/engine_resolve/band_select.js';
import { decodePngToRgba } from '../src/telescope/png-decode';
import { sceneBands } from '../src/telescope/scene-bands';
import { instantiateWorldKernel } from '../src/telescope/world-kernel';

const bytes = (path: string) => Uint8Array.from(readFileSync(path)).buffer;
const kernel = instantiateWorldKernel(bytes('src/telescope/worldgen.wasm'));

function check(engine: Awaited<typeof kernel>, biome: 'the_sky' | 'the_end' | 'crypt' | 'wizardcave' | 'pyramid',
  x: number, y: number, width: number, height: number, cells: Uint8Array) {
  const table = engineBiomeForColor(GENERATOR_CONFIG[biome].color);
  const ids = sceneBands(biome, x, y, width, height, cells, engine);
  expect(ids).toBeInstanceOf(Uint16Array);
  expect(ids!.length).toBe(cells.length);
  for (let i = 0; i < cells.length; i++) {
    const wx = x + i % width, wy = y + Math.floor(i / width);
    const expected = cells[i] === 1
      ? Math.max(0, selectComponentForCell(table, wx, wy, computeMaterialNoiseDensity(wx, wy, 1))) : 0;
    if (ids![i] !== expected) throw Error(`${biome} at ${wx},${wy}: ${ids![i]} != ${expected}`);
  }
  return ids!;
}

it('matches every fill cell of the seed 3332 stencils at absolute positions in all three worlds', async () => {
  const engine = await kernel;
  for (const [name, sky, hell] of [
    ['mining', [[-35715, -23843], [1035, -16853], [33915, -18723]], [[-34675, 25297], [775, 25427], [34315, 27857]]],
    ['cathedral', [[-34675, -23843], [1855, -19983], [35965, -23843]], [[-35715, 25297], [125, 25297], [35965, 25297]]],
  ] as const) {
    const { data, width, height } = decodePngToRgba(bytes(`lib/noita-telescope-vm/data/pixel_scenes/crypt/${name}.png`));
    const cells = Uint8Array.from({ length: width * height }, (_, i) => {
      const [r, g, b, a] = data.subarray(4 * i, 4 * i + 4);
      if (!a || !(r | g | b)) return 0;
      return r === g && g === b ? 1 : 2;
    });
    expect(cells.filter(c => c === 1).length).toBe(name === 'mining' ? 43501 : 10567);
    for (const [x, y] of sky) check(engine, 'the_sky', x, y, width, height, cells);
    for (const [x, y] of hell) check(engine, 'the_end', x, y, width, height, cells);
  }
});

it('keeps odd-sized results independent of reused memory and handles negative grid phases', async () => {
  const engine = await kernel;
  const first = check(engine, 'the_sky', -2, -1, 5, 3, Uint8Array.of(1, 1, 0, 1, 255, 1, 2, 1, 1, 3, 0, 1, 0, 1, 1));
  const copy = first.slice();
  check(engine, 'the_end', -500000, 500000, 1024, 13, new Uint8Array(1024 * 13).fill(1));
  expect(first).toEqual(copy);
});

it('matches the wall mount materials and respects the vertical limits on sand', async () => {
  const cells = new Uint8Array(400).fill(1);
  const wasm = await kernel;
  check(wasm, 'crypt', 1406, 11772, 20, 20, cells);
  check(wasm, 'crypt', 1406, 11822, 20, 20, cells);
  check(wasm, 'wizardcave', -4624, 6302, 20, 20, cells);
  check(wasm, 'pyramid', 9785, -928, 20, 20, cells);
  expect(sceneBands('crypt', 0, 420, 20, 20, cells, wasm)).toBeUndefined();
});

it('declines unsupported stencils and obsolete, failed or incomplete kernels', async () => {
  const engine = await kernel;
  const cells = new Uint8Array(9).fill(1);
  expect(sceneBands('coalmine', 0, 0, 3, 3, cells, engine)).toBeUndefined();
  expect(sceneBands('the_sky', 0.5, 0, 3, 3, cells, engine)).toBeUndefined();
  expect(sceneBands('the_sky', 2 ** 32, 0, 3, 3, cells, engine)).toBeUndefined();
  expect(sceneBands('the_end', 0, 0, 2, 3, cells, engine)).toBeUndefined();
  const old = { ...engine };
  delete old.scene_bands;
  expect(sceneBands('the_sky', 0, 0, 3, 3, cells, old)).toBeUndefined();
  for (const patch of [{ scene_bands: () => 0 },
    { scene_bands: () => { throw Error('trap'); } }, { input_ptr: () => 0 },
    { output_ptr: () => -1 }, { output_len: () => 4 }]) {
    expect(sceneBands('the_sky', 0, 0, 3, 3, cells, { ...engine, ...patch })).toBeUndefined();
  }
});
