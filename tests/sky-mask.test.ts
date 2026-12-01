import { gunzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { capturedSkyMask, loadSkyMask, restoreCaptureEdges, SkyGuide } from '../src/sky/mask';

function maskFor(rows: string[], classify: (x: number, y: number) => number) {
  const w = rows[0].length, h = rows.length, pixels = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const p = 4 * (j * w + i);
    pixels[p] = rows[j][i] === '#' ? 1 : 0;
    pixels[p + 3] = rows[j][i] === ' ' ? 0 : 255;
  }
  const { bits } = capturedSkyMask({ classify }, 0, 0, 1, w, h, pixels);
  return rows.map((row, j) => [...row].map((_, i) => {
    const n = j * w + i;
    return (bits[n >>> 3] >>> (n & 7)) & 1 ? 'S' : '.';
  }).join(''));
}

it('preserves even one-channel foreground and the black interior of a floating landmark', () => {
  const input = ['.......', '.#####.', '.#...#.', '.#####.', '... ...'];
  expect(maskFor(input, () => 2)).toEqual(['SSSSSSS', 'S.....S', 'S.....S', 'S.....S', 'SSS.SSS']);
});

it('distinguishes black exterior fringes from a second open but unconfirmed black region', () => {
  const input = ['...#...', '...#...', '...#...'];
  expect(maskFor(input, (x, y) => x === 1 && y === 1 ? 2 : 1)).toEqual(['SSS....', 'SSS....', 'SSS....']);
  expect(maskFor(input, () => 0)).toEqual(['.......', '.......', '.......']);
});

it('opens only the enclosed black component witnessed by the temple art and captures', () => {
  const capture = ['#########', '#...#...#', '#.#.#...#', '#...#...#', '#########'];
  expect(maskFor(capture, (x, y) => x === 1 && y === 1 ? 3 : 1))
    .toEqual(['.........', '.SSS.....', '.S.S.....', '.SSS.....', '.........']);
});

it('carries a single witness through narrow turns without crossing one-pixel walls', () => {
  const rows = ['#.#.#.#.#', '#.......#', '#####.###', '#.......#', '#.#.#.#.#'];
  const expected = rows.map(row => row.replaceAll('.', 'S').replaceAll('#', '.'));
  expect(maskFor(rows, (x, y) => x === 1 && y === 0 ? 2 : 1)).toEqual(expected);
  const single = new Uint8ClampedArray(4 * 7);
  for (let i = 3; i < single.length; i += 4) single[i] = 255;
  expect([...capturedSkyMask({ classify: () => 2 }, 0, 0, 1, 1, 7, single).bits]).toEqual([127]);
});

it('looks up each fine guide cell once while keeping the per-pixel capture and DZI overlap', () => {
  const bytes = gunzipSync(readFileSync(new URL('../src/sky/sky-mask-regular.bin', import.meta.url)));
  const guide = new SkyGuide(Uint8Array.from(bytes).buffer);
  const width = 65, height = 33, pixels = new Uint8ClampedArray(4 * width * height);
  for (let n = 0; n < width * height; n++) {
    pixels[4*n + 1] = n % 7 === 0 ? 1 : 0;
    pixels[4*n + 3] = n % 19 === 0 ? 0 : 255;
  }
  const scalar = {classify: guide.classify.bind(guide)};
  for (const step of [1, 2, 4, 8]) {
    const args = [-5216 - 2*step, -5408 - 2*step, step, width, height, pixels] as const;
    expect(capturedSkyMask(guide, ...args)).toEqual(capturedSkyMask(scalar, ...args));
  }
});

it('refines only visible capture edges, caches successful reads, and retries a missing child', async () => {
  // At step 2 parent (12,28) lies in open sky. The two colored pixels fall
  // in different native children so a 1×1 crop needs only one of them.
  const left = -17920 + 12 * 1024, top = -31744 + 28 * 1024;
  const native: string[] = [];
  const guide = readFileSync(new URL('../src/sky/sky-mask-regular.bin', import.meta.url));
  vi.stubGlobal('fetch', async (uri: URL | string) => {
    const url = new URL(uri);
    if (url.pathname.endsWith('.bin')) return new Response(Uint8Array.from(guide).buffer);
    if (url.pathname.includes('/17/')) {
      native.push(url.pathname.split('/').pop()!);
      if (native.length === 1) return new Response(null, {status: 503});
    }
    return new Response(url.pathname.includes('/16/') ? 'parent' : 'child');
  });
  vi.stubGlobal('createImageBitmap', async (blob: Blob) => {
    const size = 516, rgba = new Uint8ClampedArray(4 * size * size);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    if (await blob.text() === 'parent') for (const p of [10, 300]) rgba[4*((p+2)*size+p+2)] = 7;
    return {width:size, height:size, rgba, close() {}};
  });
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() {
      let pixels: Uint8ClampedArray;
      return {drawImage(im: {rgba: Uint8ClampedArray}) {pixels=im.rgba;}, getImageData() {return {data:pixels};}};
    }
  });
  let mask: Awaited<ReturnType<typeof loadSkyMask>> | undefined;
  try {
    mask = await loadSkyMask('regular', {light:true, versions:{}});
    const sample = (at: number) => mask!.raster(left + 2 * at, top + 2 * at, 1, 1, 2);
    expect((await sample(10)).alpha[0]).toBe(0);
    expect((await sample(10)).alpha[0]).toBe(254);
    expect(Array.from((await sample(10)).foreground)).toEqual([[0, 0x070000]]);
    expect(native).toEqual(['24_56.webp', '24_56.webp']);
    expect((await sample(300)).alpha[0]).toBe(254);
    expect(native).toEqual(['24_56.webp', '24_56.webp', '25_57.webp']);
  } finally {
    mask?.dispose();
    vi.unstubAllGlobals();
  }
});

it.each(['regular', 'ng-plus', 'nightmare'])('locates the captured sky temples and leaves their room walls opaque in %s', mode => {
  const path = new URL('../src/sky/sky-mask-' + mode + '.bin', import.meta.url);
  const guide = new SkyGuide(Uint8Array.from(gunzipSync(readFileSync(path))).buffer);
  expect(guide.templeRegions).toHaveLength(12);
  const period = (mode === 'regular' ? 70 : 64) * 512;
  for (const pw of [-1, 0, 1]) {
    const dx = pw * period, bossX = dx + (mode === 'nightmare' ? 12 : 13) * 512;
    expect(guide.templeAt(bossX, -10 * 512)).toBe('boss');
    expect(guide.templeAt(bossX - 1, -10 * 512)).toBeUndefined();
    expect(guide.templeAt(bossX, -8 * 512)).toBeUndefined();
    for (const [name, x, y, wallX, wallY] of [
      ['barren', -5152, -5312, -5664, -5056],
      ['potion_mimics', -1760, -5248, -1952, -4768],
      ['darkness', 3072, -4960, 2688, -4640],
    ] as const) {
      expect(guide.templeAt(dx + x, y)).toBe(name);
      for (const step of [1, 16, 32]) {
        expect(guide.classify(dx + x, y, step)).toBeGreaterThanOrEqual(2);
        expect(guide.classify(dx + wallX, wallY, step)).toBe(0);
      }
      // The three reported windows were enclosed at overview resolution.
      expect(guide.classify(dx + x, y, 32)).toBe(3);
    }
    expect(guide.templeAt(dx, -5200)).toBeUndefined();
    expect(guide.templeAt(dx - 1760, -5248 - 48 * 512)).toBeUndefined();
  }
});

it('admits air behind Minä and the suppressed desert ruin while protecting erased Mines terrain', () => {
  const path = new URL('../src/sky/sky-mask-regular.bin', import.meta.url);
  const guide = new SkyGuide(Uint8Array.from(gunzipSync(readFileSync(path))).buffer);
  for (const [x, y] of [[216, -92], [234, -85], [230, -104], [228, -106], [50860, -90]])
    expect(guide.classify(x, y, 1)).toBeGreaterThan(0);
  expect(guide.classify(1050, 150, 1)).toBe(0);
});

it('restores only the sky fraction of filtered capture edges, keeping the original weighted snow color', () => {
  const sky = new Uint8ClampedArray([148, 152, 153, 128, 0, 0, 0, 0]);
  const result = restoreCaptureEdges(sky, { alpha: Uint8Array.of(128, 0), foreground: new Map([[0, 0x355165]]) });
  expect([...result]).toEqual([127, 157, 178, 255, 0, 0, 0, 0]);
});

it.each(['regular', 'nightmare', 'ng-plus'])('uses open sky under the selected seed’s upper terrain in %s', mode => {
  const file = new URL('../src/sky/sky-mask-' + mode + '.bin', import.meta.url);
  const guide = new SkyGuide(Uint8Array.from(gunzipSync(readFileSync(file))).buffer);
  const worldWidth = (mode === 'regular' ? 70 : 64) * 512;
  for (const pw of [-1, 0, 1]) {
    const offset = pw * worldWidth;
    // The populated Regular capture has a brown solid pixel here. Both the
    // emptied capture and the published Daily terrain leave the position open.
    expect(guide.classify(offset - 1424, -15360, 16)).toBe(2);
    for (const size of [1, 16, 32, 64, 512]) {
      expect(guide.classify(offset, -8192, size)).toBe(2);
      expect(guide.classify(offset - 23 * 512, -12 * 512, size)).toBe(2);
    }
  }
});

it.each(['regular', 'nightmare', 'ng-plus'])('reads the in-game capture guide for %s at world coordinates', mode => {
  const path = new URL('../src/sky/sky-mask-' + mode + '.bin', import.meta.url);
  const packed = gunzipSync(readFileSync(path));
  const guide = new SkyGuide(Uint8Array.from(packed).buffer);
  expect(guide.classify(0, -2000, 1)).toBe(2);
  expect(guide.intersects(-512, -2560, 1024, 1024)).toBe(true);
  // The capture mod erased underground cells, including these Mines cells, to
  // the same opaque RGB black. The fully populated reference closes the floor.
  expect(guide.classify(1050, 150, 1)).toBe(0);
  expect(guide.classify(1050, 1500, 1)).toBe(0);
  expect(guide.intersects(0, 1024, 512, 1024)).toBe(false);
  expect(guide.intersects(53760 + 512, -2048, 512, 512)).toBe(false);
  expect(guide.classify(0, -64, 2048)).toBe(0);
});
