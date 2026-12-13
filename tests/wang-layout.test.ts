import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createSourceFile, isFunctionDeclaration, ScriptTarget } from 'typescript';
import { expect, it } from 'vitest';
import { browserTelescopeSource } from '../build_scripts/vite-telescope-browser';
import { maskUnclaimedChunks, minePathContacts, traceWangPath } from '../src/telescope/wang-layout';

it('marks only callbacks bordering reachable air with the restored room still excluded', () => {
  const width = 7, height = 8;
  const buffer = new Uint8Array(width * height * 3);
  const source = { width, height, buffer, pathStart: { x: 0, len: 2 },
    pixelSceneRooms: [{ startX: 3, endX: 3, startY: 4, endY: 7 }] };
  // A vertical room divides the image. A traversal via the four padding
  // rows, or treating the cleared room as open air, would reach both sites.
  const left = 5 * width + 2, right = 5 * width + 4;
  buffer[left * 3] = buffer[right * 3] = 255;
  const copy = buffer.slice();
  const contacts = minePathContacts(source)!;
  expect([contacts[left], contacts[right], contacts[left + 1]]).toEqual([1, 0, 0]);
  expect(buffer).toEqual(copy);
  expect(minePathContacts({ ...source, pixelSceneRooms: [] })![right]).toBe(1);
  expect(minePathContacts({ ...source, pathStart: null })).toBeUndefined();
});

function extract(source: string, names: string[]) {
  const ast = createSourceFile('source.js', source, ScriptTarget.Latest);
  return ast.statements.filter(s => isFunctionDeclaration(s) && names.includes(s.name?.text ?? ''))
    .map(s => s.getText(ast).replace(/^export /, '')).join('\n');
}

const forks = ['noita-telescope', 'noita-telescope-vm'];
it.each(forks)('preserves forced starts, disconnected components and path tie order for %s', async fork => {
  const file = resolve(import.meta.dirname, '../lib', fork, 'js/pathfinding.js');
  const source = await readFile(file, 'utf8');
  const { code } = await browserTelescopeSource(source, file);
  const compile = (body: string) => new Function('traceWangPath',
    extract(body, ['findMinPath', 'isOpen', 'findSequences', 'midpoint']) + '\nreturn findMinPath;')(traceWangPath);
  const original = compile(source), fast = compile(code);
  let state = 161189;
  function random() {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state >>> 0;
  }
  for (let k = 0; k < 500; k++) {
    const w = random() % 26 + 1, h = 5 + random() % 15;
    const pixels = new Uint8Array(w * h * 3);
    for (let i = 0; i < pixels.length; i += 3) {
      const color = random() % 100 < k % 100 ? 0xffffff : random() % 2 ? 0 : 0xc0ffee;
      pixels[i] = color >> 16; pixels[i + 1] = color >> 8; pixels[i + 2] = color;
    }
    const start = k % 3 ? { x: (random() % (w + 2)) - 1, len: random() % 4 } : null;
    expect(fast(pixels, w, h, start)).toEqual(original(pixels, w, h, start));
  }
  await expect(browserTelescopeSource(source.replace('0xc0ffee', '0xc00000'), file)).rejects.toThrow('Review changed Telescope pathfinding');
});

it.each(forks)('matches padded RGB, alpha-independent static art and sparse chunk ownership for %s', async fork => {
  const file = resolve(import.meta.dirname, '../lib', fork, 'js/tile_generator.js');
  const source = await readFile(file, 'utf8');
  const { code } = await browserTelescopeSource(source, file);
  expect(code).not.toContain('createImageData');
  const mask = new Function(extract(source, ['applyMasking']) + '\nreturn applyMasking;')();
  const template = { width: 5, height: 7, data: Uint8Array.from({ length: 5 * 7 * 4 }, (_, i) => i * 23) };
  const staticTile = (body: string) => new Function('document', 'TILE_SIZE', 'CHUNK_SIZE',
    extract(body, ['generateStaticTile']) + '\nreturn generateStaticTile;')(
      { createElement: () => ({ getContext: () => ({ createImageData: (w: number, h: number) =>
        ({ data: new Uint8Array(w * h * 4) }), putImageData() {} }) }) }, 10, 512);
  const staticArgs = ['static', { wangData: template }, [4, 7, 4, 7]];
  expect(staticTile(code)(...staticArgs)).toEqual(staticTile(source)(...staticArgs));
  for (const [x, y] of [[0, 0], [3, 4], [4, 3], [12, 9]]) {
    const box = [x, y, x + 4, y + 4], width = 256, height = 256;
    const pixels = new Uint8Array(width * (height + 4) * 3).fill(113);
    const claimed = new Set<string>();
    for (let b = y; b <= y + 4; b++) for (let a = x; a <= x + 4; a++)
      if ((a + b) % 3) claimed.add(a + ',' + b);
    const reference = pixels.slice();
    mask(reference, { data: new Uint8ClampedArray(width * height * 4) }, width, box, claimed);
    maskUnclaimedChunks(pixels, width, box, claimed);
    expect(Buffer.from(pixels).equals(reference)).toBe(true);
  }
  await expect(browserTelescopeSource(source.replace('offsetY = 4)', 'offsetY = 5)'), file)).rejects.toThrow('Review changed Telescope tile buffers');
});

it.each(forks)('preserves clipped RGB, stride, tile IDs and RNG consumption across reused %s Wang grids', async fork => {
  const file = resolve(import.meta.dirname, '../lib', fork, 'js/stbhw.js');
  const source = await readFile(file, 'utf8');
  const { code } = await browserTelescopeSource(source, file);
  const { copyWangTile } = await import('../src/telescope/wang-layout');
  class Stream {
    pulls = 0;
    NextU() { return Math.imul(++this.pulls, 2654435761) >>> 0; }
  }
  function compile(js: string) {
    return new Function('NollaPrng', 'copyWangTile',
      js.replace(/^import [^;]+;/gm, '').replace(/export \{[^}]*\};?/g, '').replace(/^export /gm, '')
        + '\nreturn { run: stbhw_generate_image, reset: stbhw_set_prng };')(Stream, copyWangTile);
  }
  const old = compile(source), fast = compile(code);
  const a = new Stream(), b = new Stream();
  old.reset(a); fast.reset(b);
  for (const [width, height, size] of [[49, 101, 13], [7, 3, 5], [1030, 1034, 23], [123, 51, 7], [20, 37, 1]]) {
    const tiles = Array.from({ length: 128 }, (_, i) => ({
      a: i & 1, b: (i >> 1) & 1, c: (i >> 2) & 1, d: (i >> 3) & 1, e: (i >> 4) & 1, f: (i >> 5) & 1,
      pixels: Uint8Array.from({ length: size * size * 6 }, (_, n) => (i * 97 + n * 13) & 255),
    }));
    const ts = { short_side_len: size, num_vary_x: 1, num_vary_y: 2, is_corner: true,
      num_color: [2, 2, 2, 2], h_tiles: tiles, v_tiles: tiles, num_h_tiles: 128, num_v_tiles: 128 };
    const stride = width * 3 + 13;
    const out = new Uint8Array(stride * height).fill(0x5f);
    const expected = old.run(ts, out.slice(), stride, width, height);
    const actual = fast.run(ts, out, stride, width, height);
    expect(expected).not.toBeNull();
    expect(Buffer.from(actual.pixels).equals(Buffer.from(expected.pixels))).toBe(true);
    expect(actual.tileIndices).toEqual(expected.tileIndices);
    expect(b.pulls).toBe(a.pulls);
  }
  await expect(browserTelescopeSource(source + '\n', file)).rejects.toThrow('Review changed Telescope Wang tiles');
});
