import { readFileSync } from 'node:fs';
import { packedTerrainTexturesPlugin, packTextureAtlas, textureMeans } from '../build_scripts/vite-terrain-textures';
import { atlasEntryMeanAlpha, atlasEntryMeanRGB } from '../lib/noita-telescope-vm/js/gl/material_atlas.js';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { downloadTerrainTexture } from '../src/telescope/texture-download';
import { fullPixelDataName } from '../src/telescope/full-pixel-data';
import { readMapAsset } from '../src/asset-transfer';

const indexed = vi.hoisted(() => ({ url: '/build/indexed.gz', bytes: 0, palette: 0 }));
vi.mock('virtual:noitamap-packed-textures', () => ({
  default: { 'indexed.bin': indexed, 'material_atlas.bin': { url: '/build/material-test.gz', bytes: 1024 } },
}));
vi.mock('../lib/noita-telescope-vm/data/edge_atlas.bin?url', () => ({ default: '/build/edge-atlas-pinned.bin' }));

const plain = new Uint8Array(1024).fill(47);
const gzip = Uint8Array.from(gzipSync(plain));

it('uses exactly the VM material averages for every sorted texture, including translucent texels', () => {
  const base = 'lib/noita-telescope-vm/data/material_atlas';
  const data = readFileSync(base + '.bin');
  const layout = JSON.parse(readFileSync(base + '.json', 'utf8'));
  const files = Object.keys(layout.textures).sort();
  const atlas = { width: layout.width, height: layout.height, data,
    meta: Uint16Array.from(files.flatMap(name => layout.textures[name])) };
  const means = textureMeans(data, layout);
  expect(means.length).toBe(files.length);
  for (let i = 0; i < files.length; i++) {
    expect(means[i] & 0xffffff, files[i]).toBe(atlasEntryMeanRGB(atlas, i + 1));
    expect(means[i] >>> 24, files[i]).toBe(atlasEntryMeanAlpha(atlas, i + 1));
  }
});

it('keeps invisible RGB out of the average and rejects an out-of-range atlas entry', () => {
  const data = Uint8Array.of(70, 8, 1, 0, 3, 11, 2, 127, 255, 97, 7, 0);
  const textures = { second: [1, 0, 2, 1], first: [0, 0, 1, 1] };
  expect(textureMeans(data, { width: 3, height: 1, textures })).toEqual([0, 0x40030b02]);
  textures.first[2] = 4;
  expect(() => textureMeans(data, { width: 3, height: 1, textures })).toThrow(/rectangle/);
});
it('assigns the same cache key to authored and emitted texture URLs', () => {
  const absolute = new URL('/build/edge-atlas-pinned.bin', import.meta.url);
  expect(fullPixelDataName('../data/edge_atlas.bin')).toBe('edge_atlas.bin');
  expect(fullPixelDataName('/build/edge-atlas-pinned.bin?v=123', false)).toBe('edge_atlas.bin');
  expect(fullPixelDataName(absolute.href)).toBe('edge_atlas.bin');
  expect(fullPixelDataName('https://unrelated.test/build/edge-atlas-pinned.bin')).toBeUndefined();
});

it.each([['compressed', gzip], ['decoded by HTTP', plain]] as const)(
  'returns the original texture bytes from a %s transfer', async (_, input) => {
    const fetch = vi.fn(async () => new Response(input));
    const data = await downloadTerrainTexture('material_atlas.bin', '/original', fetch, 'https://map.test/guess/');
    expect(new Uint8Array(await data.arrayBuffer())).toEqual(plain);
    expect(fetch.mock.calls).toEqual([['https://map.test/build/material-test.gz']]);
  });

it.each([['missing asset', () => new Response(null, { status: 404 })],
  ['invalid gzip', () => new Response('incomplete')],
  ['wrong decoded size', () => new Response(Uint8Array.from(gzipSync(plain.slice(1))))]] as const)(
  'retrieves the original texture for a %s', async (_, packedResponse) => {
    const fetch = vi.fn(async (url: string) => url === '/original' ? new Response(plain) : packedResponse());
    const data = await downloadTerrainTexture('material_atlas.bin', '/original', fetch);
    expect(new Uint8Array(await data.arrayBuffer())).toEqual(plain);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/build/material-test.gz', '/original']);
  });

it.each([1, 2])('uses the small texture again first after %i interrupted transfer(s)', async interruptions => {
  let left = interruptions;
  const seen: string[] = [];
  const raw = '/original', compressed = '/build/material-test.gz';
  const data = await readMapAsset(async (_signal, monitor, canRetry) => {
    const download = async (url: string) => {
      seen.push(url);
      if (url === raw) return new Response(plain);
      if (left-- <= 0) return monitor(new Response(gzip));
      return monitor(new Response(new ReadableStream({
        start(c) { c.error(new DOMException('Partial body', 'AbortError')); },
      })));
    };
    return downloadTerrainTexture('material_atlas.bin', raw, download, undefined, canRetry);
  }, r => r.arrayBuffer());
  expect(new Uint8Array(data)).toEqual(plain);
  expect(seen).toEqual(interruptions === 1 ? [compressed, compressed] : [compressed, compressed, raw]);
});

it('restores every emitted material and edge byte, including RGB under transparent texels', async () => {
  const plugin = packedTerrainTexturesPlugin(process.cwd());
  plugin.configResolved({ command: 'build' });
  const assets: Uint8Array[] = [];
  const code = await plugin.load.call({
    addWatchFile() {},
    emitFile({ source }) { return String(assets.push(source) - 1); },
  }, '\0virtual:noitamap-packed-textures');
  // Replace Rollup file references with indices into the emitted test assets.
  const manifest = new Function(code!.replace('export default', 'return')
    .replaceAll('import.meta.ROLLUP_FILE_URL_', ''))() as Record<string, { url: number; palette: number; bytes: number; means?: number[] }>;
  for (const name of ['material_atlas.bin', 'edge_atlas.bin']) {
    const bytes = readFileSync('lib/noita-telescope-vm/data/' + name);
    const pack = manifest[name];
    if (name === 'material_atlas.bin') {
      const layout = JSON.parse(readFileSync('lib/noita-telescope-vm/data/material_atlas.json', 'utf8'));
      expect(pack.means).toEqual(textureMeans(bytes, layout));
    } else expect(pack.means).toBeUndefined();
    indexed.palette = pack.palette;
    indexed.bytes = pack.bytes;
    const compressed = assets[pack.url];
    expect(compressed.length).toBeLessThan(gzipSync(bytes, { level: 9 }).length);
    for (const source of [compressed, gunzipSync(compressed)]) {
      const fetch = vi.fn(async () => new Response(Uint8Array.from(source)));
      const response = await downloadTerrainTexture('indexed.bin', '/raw', fetch, 'https://map.test/');
      expect(bytes.equals(new Uint8Array(await response.arrayBuffer())), name).toBe(true);
      expect(fetch.mock.calls).toEqual([['https://map.test/build/indexed.gz']]);
    }
  }
});

it('retains arbitrary padding bytes and distinct alpha variants in aligned palettes', async () => {
  const bytes = Buffer.from([8, 3, 4, 0, 8, 3, 4, 255, 9, 7, 4, 0, 9, 7, 4, 2, 1, 2, 3, 4]);
  const packed = packTextureAtlas(bytes, {
    width: 5, height: 1, textures: { first: [0, 0, 2, 1], second: [2, 0, 2, 1] },
  })!;
  indexed.palette = packed.count;
  indexed.bytes = bytes.length;
  const response = await downloadTerrainTexture('indexed.bin', '/raw',
    async () => new Response(Uint8Array.from(packed.indexed)));
  expect(bytes.equals(new Uint8Array(await response.arrayBuffer()))).toBe(true);
});

it('falls back when the declared layout or aligned palettes do not fit', () => {
  const bytes = Buffer.alloc(1024);
  expect(packTextureAtlas(bytes, { width: 256, height: 1, textures: { invalid: [1, 0, 256, 1] } })).toBeUndefined();
  expect(packTextureAtlas(bytes, { width: 257, height: 1, textures: {} })).toBeUndefined();
  const textures = Object.fromEntries(Array.from({ length: 256 }, (_, i) => [String(i), [i, 0, 1, 1]]));
  expect(packTextureAtlas(bytes, { width: 256, height: 1, textures })).toBeUndefined();
});

it('handles a material atlas without an external layout', async () => {
  const bytes = readFileSync('lib/noita-telescope-vm/data/material_atlas.bin');
  const packed = packTextureAtlas(bytes)!;
  indexed.palette = packed.count;
  indexed.bytes = bytes.length;
  const compressed = gzipSync(packed.indexed, { level: 7 });
  expect(compressed.length).toBeLessThan(gzipSync(bytes, { level: 9 }).length);
  for (const source of [compressed, packed.indexed]) {
    const fetch = vi.fn(async () => new Response(Uint8Array.from(source)));
    const response = await downloadTerrainTexture('indexed.bin', '/raw', fetch, 'https://map.test/');
    expect(bytes.equals(new Uint8Array(await response.arrayBuffer()))).toBe(true);
    expect(fetch.mock.calls).toEqual([['https://map.test/build/indexed.gz']]);
  }
});

it.each(['invalid index', 'truncated', 'invalid palette'])('uses the original atlas for an %s', async reason => {
  const bytes = Buffer.from([8, 3, 4, 0, 8, 3, 4, 255, 8, 3, 4, 1]);
  const packed = packTextureAtlas(bytes)!;
  indexed.bytes = bytes.length;
  indexed.palette = reason === 'invalid palette' ? 65537 : packed.count;
  if (reason === 'invalid index') packed.indexed[packed.indexed.length - 1] = 255;
  const data = reason === 'truncated' ? packed.indexed.subarray(0, -1) : packed.indexed;
  const fetch = vi.fn(async (url: string) => new Response(Uint8Array.from(url === '/raw' ? bytes : data)));
  const response = await downloadTerrainTexture('indexed.bin', '/raw', fetch);
  expect(bytes.equals(new Uint8Array(await response.arrayBuffer()))).toBe(true);
  expect(fetch.mock.calls).toEqual([['/build/indexed.gz'], ['/raw']]);
});

it('keeps the raw path for non-RGBA files and palettes larger than 16-bit indices', () => {
  expect(packTextureAtlas(Buffer.alloc(5))).toBeUndefined();
  const colors = Buffer.alloc(65537 * 4);
  for (let i = 0; i <= 65536; i++) colors.writeUInt32LE(i, i * 4);
  expect(packTextureAtlas(colors)).toBeUndefined();
});

it('requests just the original atlas without native gzip support', async () => {
  const fetch = vi.fn(async (_url: string) => new Response(plain));
  vi.stubGlobal('DecompressionStream', undefined);
  try {
    const response = await downloadTerrainTexture('indexed.bin', '/raw', fetch);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(plain);
    expect(fetch.mock.calls).toEqual([['/raw']]);
  } finally { vi.unstubAllGlobals(); }
});
