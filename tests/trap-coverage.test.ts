import { expect, it } from 'vitest';
import { trapCoverage } from '../src/telescope/trap-coverage';
import { trapCoverageInput } from '../src/telescope/trap-coverage-input';
import type { TileLayer } from '../src/telescope/telescope-adapter';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { buildEngineLattice } from 'noita-telescope-full-pixels/engine_resolve/lattice_builder.js';
import { WANG_PARAMS_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { K, resolvePixel, setTopo2WorldOffX } from 'noita-telescope-full-pixels/engine_resolve/topo2_resolve.js';
import { engineBiomeForColor, selectComponentForCell } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';

const params = WANG_PARAMS_BY_ID.map(([scale, threshold, type]: number[]) => ({ scale, threshold, type }));

it.each([
  ['crypt', 'crypt', 0x786c42, 0],
  ['pyramid', 'pyramid', 0x786c42, 0],
  ['wizardcave', 'wizardcave', 0x4c4356, 0],
  ['rainforest', 'the_sky', 0x708040, -1],
  ['rainforest_dark', 'the_end', 0xaf8040, 1],
] as const)('keeps the %s lattice and the absolute %s noise phase', (biomeName, biome, wall, plane) => {
  const buffer = new Uint8Array(51 * 55 * 3);
  const colors = [wall, wall, 0, 0, 0xff8000, wall, 0, 0xffffff, 0x979797, 0x413f24, wall, 0];
  for (let i = 0; i < 51 * 51; i++) {
    const c = colors[(i % 51 + 3 * Math.floor(i / 51)) % colors.length];
    buffer.set([c >> 16, c >> 8 & 255, c & 255], (i + 4 * 51) * 3);
  }
  const layer = { biomeName, minX: 0, minY: 0, width: 51, mapH: 51, buffer, validChunks: new Set(['0,0']) };
  const { cov, mat, GW } = buildEngineLattice([layer], GENERATOR_CONFIG, 1, 1);
  const target = engineBiomeForColor(GENERATOR_CONFIG[biome].color);
  const previous = K.worldOffX;
  try {
    for (const width of [64, 70]) {
      setTopo2WorldOffX(width * 256);
      const clear = trapCoverage(trapCoverageInput({ worldSize: width, tileLayers: [layer as unknown as TileLayer] }));
      for (const pw of [-1, 0, 1]) {
        const left = pw * Math.floor(width * 512 / 10), top = plane * 2457;
        const index = (x: number, y: number) => x - left + (y - top) * GW;
        const field = { cval: (x: number, y: number) => cov[index(x, y)], mval: (x: number, y: number) => mat[index(x, y)] };
        const expected = new Uint8Array(400), actual = new Uint8Array(400);
        for (let i = 0; i < 400; i++) {
          const x = left * 10 - width * 256 + 220 + i % 20, y = top * 10 - 7168 + 211 + Math.floor(i / 20);
          const hit = resolvePixel(field, x, y, (id: number) => params[id]);
          const id = hit.status === 3 ? selectComponentForCell(target, x, y, hit.density) : hit.mat;
          expected[i] = +(id <= 0);
          actual[i] = +clear(x, y, biome);
        }
        expect(actual).toEqual(expected);
      }
    }
  } finally { setTopo2WorldOffX(previous); }
});

it('does not claim air for missing terrain on old bakes', () => {
  const input = trapCoverageInput({ worldSize: 70, tileLayers: [] });
  expect(input).toBeUndefined();
  expect(trapCoverage(input)(1421, 11782, 'crypt')).toBe(false);
});
