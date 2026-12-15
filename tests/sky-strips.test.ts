import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { expect, it, vi } from 'vitest';
import { packSkyCounts, packSkyStrips } from '../build_scripts/vite-sky-strips';
import { skyDirectory, SkyMatte } from '../src/sky/matte';
import { loadSkyDirectory, skyStripReader, type SkyStripIndex } from '../src/sky/matte-strips';
import type { SkyMode } from '../src/sky/modes';

function capture(mode: SkyMode) {
  const read = (suffix: string) => Uint8Array.from(gunzipSync(
    readFileSync(new URL('../src/sky/' + mode + '-matte' + suffix + '.bin', import.meta.url))));
  const overview = read('').buffer;
  const all = read('-fine');
  const { directory, strips } = packSkyStrips(overview, all);
  const index: SkyStripIndex = {
    directory, strips: strips.map((part, i) => part && [String(i), part.sha256]),
  };
  const load = (name: string) => Uint8Array.from(gunzipSync(strips[Number(name)]!.gzip)).buffer;
  return { overview, all, index, load };
}

const original = capture('regular');
const close = { x: -6144, y: -5632, width: 512, height: 512, step: 2 };

it.each(['regular', 'nightmare', 'ng-plus'] as const)('reconstructs every %s opacity at all coarse levels', async mode => {
  const { overview, all, index } = mode === 'regular' ? original : capture(mode);
  const counts = packSkyCounts(overview, all);
  const source = Uint8Array.from(gunzipSync(counts.gzip)).buffer;
  const fallback = vi.fn(async () => overview);
  const read = vi.fn(async () => source);
  const packed: SkyStripIndex = { ...index, counts: ['counts', counts.bytes, counts.sha256] };
  const restored = await loadSkyDirectory(packed, read, fallback);
  expect(read).toHaveBeenCalledExactlyOnceWith('counts');
  expect(fallback).not.toHaveBeenCalled();
  expect(Buffer.from(restored).equals(Buffer.from(overview))).toBe(true);
});

it('uses the full matte if packed data is missing, truncated, corrupt or from a different capture', async () => {
  const { overview, all, index } = original;
  const counts = packSkyCounts(overview, all);
  const source = Uint8Array.from(gunzipSync(counts.gzip)).buffer;
  const wrong = source.slice(0);
  new DataView(wrong).setInt32(4, 0, true); // A different origin can otherwise have a valid layout.
  const read = vi.fn(async () => source)
    .mockRejectedValueOnce(Error('missing')).mockResolvedValueOnce(source.slice(0, -1)).mockResolvedValueOnce(wrong);
  const fallback = vi.fn(async () => overview);
  for (const sha of [counts.sha256, counts.sha256, counts.sha256, 'wrong']) {
    const result = await loadSkyDirectory({ ...index, counts: ['counts', counts.bytes, sha] }, read, fallback);
    expect(result).toBe(overview);
  }
  expect(fallback).toHaveBeenCalledTimes(4);
});

it.each(['regular', 'nightmare', 'ng-plus'] as const)('preserves every compressed %s record and loads a strip once', async mode => {
  const { overview, all, index, load } = mode === 'regular' ? original : capture(mode);
  const { count, offsets } = skyDirectory(overview);
  const fetch = vi.fn(async (name: string) => load(name));
  const read = skyStripReader(overview, index, fetch)!;
  expect(fetch).not.toHaveBeenCalled();
  const records = await Promise.all(Array.from({ length: count }, (_, i) => read(i)));
  for (const [i, record] of records.entries()) {
    const start = offsets.getUint32(i * 4, true), end = offsets.getUint32(i * 4 + 4, true);
    if (record.length !== end - start || !Buffer.from(record).equals(all.subarray(start, end)))
      throw Error('Changed sky record ' + i);
  }
  await read(0);
  expect(fetch).toHaveBeenCalledTimes(index.strips.filter(Boolean).length);
});

it('does not fetch strips for an overview and shares nearby reads across caller lifetimes', async () => {
  const { overview, all, index, load } = original;
  const full = vi.fn(async () => all.buffer);
  const fetch = vi.fn(async (name: string) => load(name));
  const matte = new SkyMatte(overview, full, skyStripReader(overview, index, fetch));
  const reference = new SkyMatte(overview, async () => all.buffer);
  const far = { ...close, x: close.x + 35840 };
  expect(await matte.raster({ ...close, width: 64, height: 64, step: 16 })).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
  const [left, right] = await Promise.all([matte.raster(close), matte.raster(far)]);
  expect(left && Buffer.from(left).equals((await reference.raster(close))!)).toBe(true);
  expect(right && Buffer.from(right).equals((await reference.raster(far))!)).toBe(true);
  expect(fetch.mock.calls.length).toBeLessThanOrEqual(4);
  const calls = fetch.mock.calls.length;
  await matte.raster(close);
  expect(fetch).toHaveBeenCalledTimes(calls);
  expect(full).not.toHaveBeenCalled();
});

it.each(['missing', 'cut', 'damaged', 'wrong capture', 'wrong directory', 'wrong count'])(
  'recovers from a %s strip using one shared archive', async issue => {
    const { overview, all, load } = original;
    const index = structuredClone(original.index);
    if (issue === 'wrong directory') index.directory = 'old';
    if (issue === 'wrong count') index.strips.pop();
    const fetch = vi.fn(async (name: string) => {
      if (issue === 'missing') throw Error('offline');
      const data = load(name);
      if (issue === 'cut') return data.slice(0, -1);
      if (issue === 'wrong capture') return load('4');
      new Uint8Array(data)[0] ^= 1;
      return data;
    });
    const full = vi.fn(async () => all.buffer);
    const actual = new SkyMatte(overview, full, skyStripReader(overview, index, fetch));
    const expected = new SkyMatte(overview, async () => all.buffer);
    const regions = [close, { ...close, x: close.x + 35840 }, { ...close, x: close.x - 35840 }];
    const results = await Promise.all(regions.map(rect => actual.raster(rect)));
    for (const [i, rect] of regions.entries()) {
      const pixels = await expected.raster(rect);
      expect(pixels && Buffer.from(pixels).equals(results[i]!)).toBe(true);
    }
    expect(full).toHaveBeenCalledOnce();
    if (issue === 'wrong directory' || issue === 'wrong count') expect(fetch).not.toHaveBeenCalled();
  });

it('retries an offline fallback without permanently caching a rejected strip', async () => {
  const { overview, all, index } = original;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const fetch = vi.fn(async () => { throw Error('unavailable'); });
  const full = vi.fn(async () => all.buffer).mockRejectedValueOnce(Error('offline'));
  const matte = new SkyMatte(overview, full, skyStripReader(overview, index, fetch));
  try {
    await expect(matte.raster(close)).rejects.toThrow('offline');
    await expect(matte.raster(close)).rejects.toThrow('offline');
    clock.mockReturnValue(1100);
    expect(await matte.raster(close)).toBeTruthy();
    expect(fetch).toHaveBeenCalledOnce();
    expect(full).toHaveBeenCalledTimes(2);
  } finally { clock.mockRestore(); }
});

it('refuses incomplete source captures and duplicate directory entries at build time', () => {
  const { overview, all } = original;
  expect(() => packSkyStrips(overview, all.subarray(1))).toThrow('Incomplete');
  const copy = overview.slice(0);
  const { dir } = skyDirectory(copy);
  const first = dir.findIndex(id => id > 1);
  dir[first] = dir.find((id, i) => i > first && id > 1)!;
  expect(() => packSkyStrips(copy, all)).toThrow('Invalid sky record');
});
