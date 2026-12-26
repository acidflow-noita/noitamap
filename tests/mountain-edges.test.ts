import { readFile } from 'node:fs/promises';
import { it, expect, vi } from 'vitest';
import * as kernel from '../src/telescope/world-kernel';
import { createPixelTerrainOwnership } from '../src/telescope/mountain-terrain-ownership';

it('matches the scalar owner at every Mines border cell, including negative coordinates and changed neighbours', async () => {
  const engine = await kernel.instantiateWorldKernel(Uint8Array.from(await readFile('src/telescope/worldgen.wasm')).buffer);
  const active = vi.spyOn(kernel, 'worldKernel').mockReturnValue(engine);
  let checks = 0, scalarMs = 0, nativeMs = 0;
  try {
    for (const width of [70, 64]) {
      const col = width / 2 + 3, row = 14;
      const pixels = new Uint32Array(width * 48).fill(0x36d517);
      pixels[row * width + col] = 0xe08080;
      pixels[row * width + col - 1] = 0xd57917;
      pixels[(row + 1) * width + col + 1] = 0xd56517;
      const config = { coalmine: { color: 0xd57917, wangFile: 'a' }, coalmine_alt: { color: 0xd56517, wangFile: 'b' } };
      const layer = (biomeName: string, cell: string) => ({ biomeName, buffer: new Uint8Array(3), validChunks: new Set([cell]) });
      const layers = [layer('coalmine', [col - 1, row].join()), layer('coalmine_alt', [col + 1, row + 1].join())];
      for (const top of [0x408080, 0x36d517, 0xd57917]) {
        pixels[(row - 1) * width + col] = top;
        if (top === 0xd57917) layers[0].validChunks.add([col, row - 1].join());
        const terrain = createPixelTerrainOwnership(layers, pixels, pixels, config, width);
        for (const pw of [-1, 0, 1]) {
          const left = (pw * width + col) * 512 - width * 256;
          const start = performance.now();
          const points = terrain.mountainEdges!(left, 0)!;
          nativeMs += performance.now() - start;
          expect(points).toBeInstanceOf(Uint32Array);
          expect(points.length).toBeGreaterThan(0);
          expect(terrain.mountainEdges!(left, 0)).toBe(points);
          const reference = performance.now();
          let slot = 0;
          for (let y = 0; y < 512; y++) for (let x = 0; x < 512; x++) {
            if (x >= 42 && y >= 42 && x <= 470 && y <= 470) continue;
            const id = terrain.at(left + x, y);
            checks++;
            if (id < 0) continue;
            const expected = (id << 18) | (y << 9) | x;
            if (points[slot] !== expected) throw Error('Mismatched border at ' +
              [left + x, y, width, top] + ' got ' + points[slot] + ' expected ' + expected);
            slot++;
          }
          expect(points.length).toBe(slot);
          scalarMs += performance.now() - reference;
        }
      }
    }
    console.log('Mountain edge parity', { checks, nativeMs, scalarMs });
  } finally { active.mockRestore(); }
}, 30000);
