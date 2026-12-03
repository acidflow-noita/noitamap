import { gzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { downloadTerrainTexture } from '../src/telescope/texture-download';
import { fullPixelDataName } from '../src/telescope/full-pixel-data';

vi.mock('virtual:noitamap-packed-textures', () => ({
  default: { 'material_atlas.bin': { url: '/build/material-test.gz', bytes: 1024 } },
}));
vi.mock('../lib/noita-telescope-vm/data/edge_atlas.bin?url', () => ({ default: '/build/edge-atlas-pinned.bin' }));

const plain = new Uint8Array(1024).fill(47);
const gzip = Uint8Array.from(gzipSync(plain));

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
