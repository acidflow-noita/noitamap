import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { loadEffectTexture } from '../src/portals/effect-texture';

const effects = vi.hoisted(() => ({} as Record<string, { url: string; bytes: number }>));
vi.mock('virtual:noitamap-packed-effects', () => ({ default: effects }));

afterEach(() => vi.unstubAllGlobals());

it.each(['portal', 'sun'] as const)('restores every %s texture byte from gzip or transparent HTTP decompression', async kind => {
  const path = kind === 'portal' ? 'assets' : 'suns';
  const bytes = readFileSync(`src/portals/${path}/effects.bin`);
  const url = `/build/${kind}.bin.gz`;
  effects[kind + '-effects.bin'] = { url, bytes: bytes.length };
  for (const source of [gzipSync(bytes, { level: 9 }), bytes]) {
    const fetcher = vi.fn(async () => new Response(Uint8Array.from(source)));
    vi.stubGlobal('fetch', fetcher);
    const result = await loadEffectTexture(kind, new URL('https://map.test/original.bin'));
    expect(bytes.equals(new Uint8Array(result))).toBe(true);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(url, { signal: undefined });
  }
});

it.each(['missing', 'truncated', 'wrong length', 'html', 'unsupported'])('uses the original texture for %s gzip', async reason => {
  const raw = new URL('https://map.test/portal.bin'), bytes = new Uint8Array(256).fill(33);
  effects['portal-effects.bin'] = { url: '/packed.gz', bytes: bytes.length };
  if (reason === 'unsupported') vi.stubGlobal('DecompressionStream', undefined);
  const fetcher = vi.fn(async (url: URL | string) => {
    if (url === raw) return new Response(bytes);
    if (reason === 'missing') return new Response(null, { status: 404 });
    if (reason === 'html') return new Response(bytes, { headers: { 'Content-Type': 'text/html' } });
    const gzip = gzipSync(bytes.slice(1));
    return new Response(Uint8Array.from(reason === 'truncated' ? gzip.slice(0, -3) : gzip));
  });
  vi.stubGlobal('fetch', fetcher);
  expect(new Uint8Array(await loadEffectTexture('portal', raw))).toEqual(bytes);
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(reason === 'unsupported' ? [raw] : ['/packed.gz', raw]);
});

it('does not start a second download after a map switch cancels the overlay', async () => {
  const controller = new AbortController();
  effects['portal-effects.bin'] = { url: '/packed.gz', bytes: 64 };
  const fetcher = vi.fn(async () => { controller.abort(); throw controller.signal.reason; });
  vi.stubGlobal('fetch', fetcher);
  await expect(loadEffectTexture('portal', new URL('https://map.test/portal.bin'), controller.signal))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(fetcher).toHaveBeenCalledExactlyOnceWith('/packed.gz', { signal: controller.signal });
});
