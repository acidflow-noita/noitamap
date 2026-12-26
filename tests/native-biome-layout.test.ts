import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'vite';
import { expect, it, vi } from 'vitest';
import { browserTelescopeSource, telescopeBrowserFilter } from '../build_scripts/vite-telescope-browser';
import { generateBiomeLayout, regularBiomeLayout } from '../src/worldgen/biome-layout';
import { layoutForSeed } from '../src/worldgen/layout';
import { worldKernel, type WorldKernel } from '../src/telescope/world-kernel';

// Exercise the lazy TypeScript path independently of the explicitly loaded WASM.
vi.mock('../src/telescope/world-kernel', () => ({ worldKernel: vi.fn() }));

const root = resolve(import.meta.dirname, '..');
const wasm = resolve(root, 'src/telescope/worldgen.wasm');
const UPNG = createRequire(resolve(root, 'package.json'))('upng-js');
type Kernel = NonNullable<Parameters<typeof generateBiomeLayout>[5]>;

async function engine(): Promise<WorldKernel> {
  const bytes = Uint8Array.from(await readFile(wasm));
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance.exports as WorldKernel;
}

async function template(folder: string, suffix: string, width: number) {
  const path = resolve(folder, 'data/biome_maps/biome_map' + suffix + '.png');
  const image = UPNG.decode(Uint8Array.from(await readFile(path)).buffer);
  expect([image.width, image.height]).toEqual([width, 48]);
  const rgba = new Uint8Array(UPNG.toRGBA8(image)[0]);
  // Match the map's post-decode input and preserve the cached source over
  // repeated calls. Alpha in the template is ignored by the generator.
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i] === 0 && rgba[i + 1] === 0 && rgba[i + 2] === 0x40) rgba[i + 2] = 0x42;
  }
  return rgba;
}

it.each(['noita-telescope', 'noita-telescope-vm'])(
  'matches %s for both modes, every selectable NG level and seed wrapping',
  async fork => {
    const kernel = await engine();
    const folder = resolve(root, 'lib', fork);
    const js = resolve(folder, 'js');
    const fullPixels = fork.endsWith('-vm');
    const [normal, ngp, nightmare] = await Promise.all([
      template(folder, '', 70),
      template(folder, '_newgame_plus', 64),
      template(folder, '_nightmare', 64),
    ]);
    const original = [normal, ngp, nightmare].map(data => data.slice());
    const rng = resolve(js, 'nolla_prng.js');
    expect(telescopeBrowserFilter.test(rng)).toBe(true);
    expect(telescopeBrowserFilter.test(resolve(js, 'biome_generator.js'))).toBe(false);
    const server = await createServer({
      root, configFile: false, logLevel: 'error',
      plugins: [{
        name: 'biome-rng-reference', enforce: 'pre',
        transform(code, id) {
          if (resolve(id) === rng) return browserTelescopeSource(code, id);
        },
      }],
      server: { middlewareMode: true, hmr: false, watch: null, ws: false },
      optimizeDeps: { noDiscovery: true },
    });
    try {
      const { generateBiomeData } = await server.ssrLoadModule('/lib/' + fork + '/js/biome_generator.js');
      const levels = [...Array.from({ length: 29 }, (_, i) => i), 0xffffffff];
      for (const mode of ['normal', 'nightmare']) {
        for (const level of levels) {
          const base = level ? ngp : mode === 'nightmare' ? nightmare : normal;
          const width = base === normal ? 70 : 64;
          for (const seed of [0, 1, 2, 3, 195331, 0x7fffffff, 0x80000000, 0xfffffffe, 0xffffffff]) {
            const expected = generateBiomeData(seed, level, mode, base, width, 48);
            const result = generateBiomeLayout(seed, level, mode, base, fullPixels, kernel);
            const fallback = await layoutForSeed(seed, level, mode, base, fullPixels);
            if (base === normal) expect(isDeepStrictEqual(regularBiomeLayout(base), expected)).toBe(true);
            // Includes all three planes and every orb field in order.
            expect(isDeepStrictEqual(result, expected), [fork, mode, level, seed].join(' ')).toBe(true);
            expect(isDeepStrictEqual(fallback, expected), ['fallback', fork, mode, level, seed].join(' ')).toBe(true);
          }
        }
      }
      expect(isDeepStrictEqual([normal, ngp, nightmare], original)).toBe(true);
    } finally {
      await server.close();
    }
  }, 30000,
);

it('recovers the full-pixel Nightmare layout after a failed kernel and rejects truncated input', async () => {
  const kernel = await engine();
  const base = new Uint8ClampedArray(64 * 48 * 4);
  const expected = generateBiomeLayout(3, 1, 'nightmare', base, true, kernel);
  const trap = vi.fn(() => { throw new Error('unavailable'); });
  vi.mocked(worldKernel).mockReturnValueOnce({ ...kernel, biome_layout: trap });
  const recovered = await layoutForSeed(3, 1, 'nightmare', base, true);
  expect(trap).toHaveBeenCalledOnce();
  expect(isDeepStrictEqual(recovered, expected)).toBe(true);
  expect(recovered.pixels[47 * 64 + 8]).toBe(0xffe1cd32);
  await expect(layoutForSeed(3, 1, 'nightmare', base.subarray(1), true)).rejects.toThrow(RangeError);
});

it('preserves RGB, forces alpha, repeats the final rows and owns all three buffers', async () => {
  const kernel = await engine();
  const width = 70, height = 48;
  const data = new Uint8ClampedArray(width * height * 4 + 16).subarray(8, -8);
  data.set([0, 0, 0x42, 0, 0x12, 0x34, 0x56, 3]);
  data.set([0xfe, 0xcb, 0x90, 2], data.length - 4);
  const result = generateBiomeLayout(0, 0, 'normal', data, false, kernel)!;
  expect(result.orbs).toEqual([]);
  const { pixels, heavenPixels, hellPixels } = result;
  expect(new Set([pixels.buffer, heavenPixels.buffer, hellPixels.buffer, kernel.memory.buffer]).size).toBe(4);
  // Another call is allowed to overwrite the entire native input and output.
  expect(generateBiomeLayout(1, 3, 'nightmare', new Uint8Array(64 * 48 * 4), true, kernel)).toBeDefined();
  expect(pixels[0]).toBe(0xff000042);
  expect(pixels[1]).toBe(0xff123456);
  expect(pixels.at(-1)).toBe(0xfffecb90);
  for (let y = 0; y < height; y++) {
    expect(heavenPixels[y * width + 1]).toBe(0xff123456);
    expect(hellPixels[(y + 1) * width - 1]).toBe(0xfffecb90);
  }
});

it('declines unsupported inputs and missing, malformed or failed kernels', async () => {
  const kernel = await engine();
  const base = new Uint8Array(64 * 48 * 4);
  for (const bad of [-1, NaN, 0.75, 0x100000000, Infinity]) {
    expect(generateBiomeLayout(bad, 1, 'normal', base, false, kernel)).toBeUndefined();
    expect(generateBiomeLayout(0, bad, 'normal', base, false, kernel)).toBeUndefined();
  }
  expect(generateBiomeLayout(0, 1, 'unknown', base, false, kernel)).toBeUndefined();
  expect(generateBiomeLayout(0, 0, 'normal', base, false, kernel)).toBeUndefined();
  expect(generateBiomeLayout(0, 1, 'normal', base.subarray(1), false, kernel)).toBeUndefined();
  const attempt = (candidate?: Kernel) => generateBiomeLayout(1, 1, 'normal', base, false, candidate);
  expect(attempt()).toBeUndefined();
  expect(attempt({ ...kernel, biome_layout: undefined })).toBeUndefined();
  for (const ptr of [0, -1, NaN, 0x7fffffff]) {
    expect(attempt({ ...kernel, input_ptr: () => ptr })).toBeUndefined();
    expect(attempt({ ...kernel, output_ptr: () => ptr })).toBeUndefined();
  }
  expect(attempt({ ...kernel, biome_layout: () => 0 })).toBeUndefined();
  expect(attempt({ ...kernel, biome_layout: () => { throw new Error('trap'); } })).toBeUndefined();
  expect(attempt({ ...kernel, output_len: () => 16 })).toBeUndefined();
  expect(attempt({ ...kernel, output_ptr: () => kernel.output_ptr() + 1 })).toBeUndefined();
  expect(attempt({ ...kernel, output_ptr: () => {
    const ptr = kernel.output_ptr();
    new Uint32Array(kernel.memory.buffer, ptr + base.length * 3, 1)[0] = 48 << 16;
    return ptr;
  } })).toBeUndefined();
  expect(attempt(kernel)).toBeDefined();
});
