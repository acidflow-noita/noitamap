import { expect, it } from 'vitest';
import { lukkiCell, lukkiSeam, lukkiSeamCell, lukkiSolid } from '../src/telescope/lukki-contact';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { buildEngineLattice } from 'noita-telescope-full-pixels/engine_resolve/lattice_builder.js';
import { WANG_PARAMS_BY_ID } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { K, resolvePixel, setTopo2WorldOffX } from 'noita-telescope-full-pixels/engine_resolve/topo2_resolve.js';
import { engineBiomeForColor, selectComponentForCell } from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import { ids as liquids } from '../src/telescope/scene-liquid-palette.json';

const params = WANG_PARAMS_BY_ID.map(([scale, threshold, type]: number[]) => ({ scale, threshold, type }));
const read = (id: number) => params[id];

it.each(['rainforest', 'rainforest_open', 'rainforest_dark'])('matches the pixel resolver inside a %s window', biomeName => {
  // Keep the same source region in both map widths and both parallel worlds.
  // Only its absolute noise phase changes.
  const biome = engineBiomeForColor(GENERATOR_CONFIG[biomeName].color);
  const colors = [0, 0x00ff00, 0x636363, 0x979797, 0xcbcbcb, 0xebebeb, 0xffffff,
    0x708040, 0xaf8040, 0x413f24, 0x2f554c, 0x563e66];
  const grid = new Uint16Array(32 * 32), buffer = new Uint8Array(32 * 36 * 3);
  for (let i = 0; i < grid.length; i++) {
    const rgb = colors[((i & 31) + 3 * (i >> 5)) % colors.length];
    grid[i] = lukkiCell(rgb);
    buffer.set([rgb >> 16, rgb >> 8 & 255, rgb & 255], (i + 4 * 32) * 3);
  }
  const layer = { biomeName, minX: 0, minY: 0, width: 32, mapH: 32, buffer, validChunks: new Set(['0,0']) };
  const { cov, mat, GW } = buildEngineLattice([layer], GENERATOR_CONFIG, 1, 1);
  const previous = K.worldOffX;
  try {
    for (const width of [64, 70]) for (const pw of [-1, 0, 1]) {
      const center = width * 256, left = 1460 + pw * Math.floor(width * 512 / 10), top = 1510;
      setTopo2WorldOffX(center);
      const index = (x: number, y: number) => (y - top) * GW + (x - left);
      const field = {
        cval: (x: number, y: number) => cov[index(x, y)],
        mval: (x: number, y: number) => mat[index(x, y)],
      };
      const actual = new Uint8Array(4096), expected = new Uint8Array(4096);
      for (let i = 0; i < actual.length; i++) {
        const x = left * 10 - center + 34 + (i * 109 % 251);
        const y = top * 10 - 7168 + 34 + (i * 157 % 253);
        const cell = resolvePixel(field, x, y, read);
        const id = cell.status === 3 ? selectComponentForCell(biome, x, y, cell.density) : cell.mat;
        actual[i] = +lukkiSolid(grid, left, top, x, y, center);
        expected[i] = +(id > 0 && !liquids.includes(id));
      }
      expect(actual).toEqual(expected);
    }
  } finally { setTopo2WorldOffX(previous); }
});

it('takes edge votes from the same source region before stitching adjacent chunks', () => {
  // First compare the source material at an internal seam, then its wrap
  // around the outside columns of a region. The four header rows are unused.
  const width = 51, height = 51;
  const buffer = new Uint8Array(width * (height + 4) * 3);
  const offset = (x: number, y: number) => ((y + 4) * width + x) * 3;
  const wood = [0x41, 0x3f, 0x24];
  const woodland = buffer.slice();
  for (let y = 0; y < height; y++) woodland.set(wood, offset(50, y));
  const cells = new Uint16Array(32 * 32);
  const layers = [woodland, buffer].map((buffer, x) => ({ biomeName: 'rainforest', minX: x, minY: 0, width,
    mapH: height, buffer, validChunks: new Set([x + ',0']) }));
  const left = 35, top = 6;
  const { cov, mat, GW } = buildEngineLattice(layers, GENERATOR_CONFIG, 2, 1);
  const field = { cval: (x: number, y: number) => cov[y * GW + x], mval: (x: number, y: number) => mat[y * GW + x] };
  for (let i = 0; i < cells.length; i++) {
    const x = left + (i & 31), y = top + (i >> 5);
    const source = layers[+(x >= width)].buffer;
    const start = offset(x % width, y);
    const value = lukkiCell(source[start] << 16 | source[start + 1] << 8 | source[start + 2]);
    cells[i] = !value && lukkiSeam(x, y) ? lukkiSeamCell(source, width, start) : value;
  }
  const center = K.worldOffX;
  for (let u = 501; u <= 509; u++) {
    const x = u - center, y = 254 - 7168;
    const result = resolvePixel(field, x, y, read);
    expect(lukkiSolid(cells, left, top, x, y, center), String(u)).toBe(result.status === 2);
  }
  const blank = lukkiSeamCell(buffer, width, offset(0, 0));
  buffer.set(wood, offset(0, -1));
  expect(lukkiSeamCell(buffer, width, offset(0, 0))).toBe(blank);
  buffer.set(wood, offset(0, height - 1));
  expect(lukkiSeamCell(buffer, width, offset(0, 0))).toBe(lukkiSeamCell(woodland, width, offset(0, 0)));
  expect(lukkiSeamCell(buffer, width, offset(0, 0))).not.toBe(blank);
});
