import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { afterEach, expect, it, vi } from 'vitest';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import * as engine from '../src/telescope/world-kernel';
import { packWorkerLayout, unpackWorkerLayout } from '../src/telescope/worker-layout';
import { layoutForSeed } from '../src/worldgen/layout';
import { generateClassicTiles, generateFullTiles } from '../src/worldgen/tile-layout';

type Image = { data: Uint8Array; width: number; height: number };
type Config = Parameters<typeof generateFullTiles>[3];
const root = process.cwd();
const png = createRequire(resolve(root, 'package.json'))('upng-js');
const kernel = readFileSync(resolve(root, 'src/telescope/worldgen.wasm'));
const images = new Map<string, Image>();
function image(dir: string, path: string): Image {
  const file = resolve(dir, path), cached = images.get(file);
  if (cached) return cached;
  const decoded = png.decode(Uint8Array.from(readFileSync(file)).buffer);
  const data = new Uint8Array(png.toRGBA8(decoded)[0]);
  if (path.includes('biome_maps/')) for (let i = 0; i < data.length; i += 4) {
    if (!data[i] && !data[i + 1] && data[i + 2] === 64) data[i + 2] = 66;
  }
  const result = { width: decoded.width, height: decoded.height, data };
  images.set(file, result);
  return result;
}

let mask: Image;
vi.mock('../src/telescope/template-inputs', () => ({ preparedTemplate: () => mask }));
afterEach(() => vi.restoreAllMocks());

/** Bundle only the pinned reference. It runs its own JS generator, room
 * detection and route search. No DOM, production kernel or network involved. */
async function reference(dir: string) {
  const bundle = await build({
    stdin: { contents: "export { GENERATOR_CONFIG } from './generator_config.js'; export { generateBiomeTiles } from './tile_generator.js';", resolveDir: dir },
    format: 'iife', globalName: 'Legacy', platform: 'neutral', target: 'es2022', bundle: true, write: false,
    plugins: [{ name: 'local-tile-reference', setup(builder) {
      builder.onLoad({ filter: /[\\/]template-inputs\.ts$/ }, () => ({ contents: 'export const preparedTemplate = () => entrance;' }));
      builder.onLoad({ filter: /[\\/]world-kernel\.ts$/ }, () => ({ contents: 'export const worldKernel = () => undefined;' }));
      builder.onLoad({ filter: /[\\/](?:tile_generator|biome_hacks|pathfinding|stbhw)\.js$/ }, async ({ path }) =>
        ({ contents: (await browserTelescopeSource(readFileSync(path, 'utf8'), path)).code }));
      builder.onLoad({ filter: /[\\/](?:pixel_scene_generation|utils)\.js$/ }, ({ path }) => {
        const rooms = path.endsWith('pixel_scene_generation.js');
        const fn = rooms ? 'blockOutRooms' : 'getWorldCenter';
        const source = readFileSync(path, 'utf8').match(new RegExp('export function ' + fn + '\\([\\s\\S]*?\\n\\}'))![0];
        return { contents: (rooms ? "import { BLOCKED_COLORS } from './pixel_scene_config.js';\n" : '') + source };
      });
    } }],
  });
  return new Function('entrance', bundle.outputFiles[0].text + '\nreturn Legacy;')(mask) as {
    GENERATOR_CONFIG: Config; generateBiomeTiles: typeof generateFullTiles;
  };
}

function compare(actual: Awaited<ReturnType<typeof generateFullTiles>>, expected: typeof actual) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) {
    const a = actual[i], b = expected[i];
    const description = a.biomeName + ' at ' + a.minX + ',' + a.minY;
    assert.deepEqual(Object.keys(a), Object.keys(b), description);
    assert.deepEqual(a, b, description);
    if (a.validChunks) assert.deepEqual([...a.validChunks], [...b.validChunks!], description);
  }
}

it.each([false, true])('matches ordered layers, paths, rooms and pixels for full=%s with and without Wasm', async full => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const dir = resolve(root, 'lib', full ? 'noita-telescope-vm' : 'noita-telescope', 'js');
  mask = image(dir, '../data/wang_tiles/extra_layers/coalmine.png');
  const { GENERATOR_CONFIG: config, generateBiomeTiles: baseline } = await reference(dir);
  for (const biome of Object.values(config)) {
    biome.enabled = true;
    if (biome.wangFile) biome.wangData = image(dir, biome.wangFile);
  }
  const subject = full ? generateFullTiles : generateClassicTiles;
  const native = await engine.instantiateWorldKernel(Uint8Array.from(kernel).buffer);
  const active = vi.spyOn(engine, 'worldKernel').mockReturnValue(undefined);
  for (const [seed, level, game, extra] of [
    [786433191, 0, 'normal', 0], [0, 0, 'normal', 3],
    [0xffffffff, 1, 'normal', 0], [786433191, 0, 'nightmare', 0], [12345678, 2, 'nightmare', 0],
  ] as const) {
    const suffix = level ? '_newgame_plus' : game === 'nightmare' ? '_nightmare' : '';
    const base = image(dir, '../data/biome_maps/biome_map' + suffix + '.png');
    const { pixels } = await layoutForSeed(seed, level, game, base.data, full);
    const args = [pixels, base.width, base.height, config, seed, level, extra, game] as const;
    const expected = await baseline(...args);
    active.mockReturnValue(undefined);
    const fallback = await subject(...args);
    compare(fallback, expected);
    active.mockReturnValue(native);
    compare(await subject(...args), expected);
    if (full && !level && game === 'normal') {
      const compact = packWorkerLayout(fallback)!;
      compare(unpackWorkerLayout(compact.layers, compact.fills)!, expected);
    }
  }
  // Mine connectivity must be recorded before horizontal and vertical repeats.
  const mine = { ...config.coalmine, offsetY: 0, extraRerolls: 2 };
  const large = [new Uint32Array(21 * 21).fill(mine.color), 21, 21, { coalmine: mine }, 42, 0] as const;
  compare(await subject(...large), await baseline(...large));
  // A region narrower than the forced start exhausts all 99 retries. A
  // fixed-point seed accepts its first identical failed route immediately.
  for (const seed of [0, 42]) {
    let pauses = 0, expectedPauses = 0;
    const small = [Uint32Array.of(mine.color), 1, 1, { coalmine: mine }, seed, 0, 1, 'normal'] as const;
    const original = await baseline(...small, () => { expectedPauses++; return undefined; });
    const generated = await subject(...small, () => { pauses++; return undefined; });
    compare(generated, original);
    expect(pauses).toBe(expectedPauses);
    expect(pauses).toBe(seed === 0 ? 3 : 101);
  }
}, 20_000);

it('keeps fill-only layers exclusive to full and skips scene-only, disabled and missing templates', async () => {
  const config = {
    wall: { color: 1, enabled: true, fillMaterial: 'wall' },
    air: { color: 2, enabled: true, fillMaterial: 'air', sceneOnly: true },
    off: { color: 3, enabled: false, fillMaterial: 'off' },
    absent: { color: 4, enabled: true, wangFile: '../absent.png' },
  };
  const args = [Uint32Array.of(0, 2, 3, 4, 1), 5, 1, config, 1, 0] as const;
  expect(await generateClassicTiles(...args)).toEqual([]);
  expect(await generateFullTiles(...args)).toMatchObject([
    { biomeName: 'wall', isFill: true, buffer: null, width: 52, correctedX: 2040, minX: 4 },
  ]);
  await expect(generateFullTiles(...args, 0, 'normal', () => Promise.reject(Error('cancelled')))).rejects.toThrow('cancelled');
});
