import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as kernel from '../src/telescope/world-kernel';
import { maskUnclaimedChunks, minePathContacts } from '../src/telescope/wang-layout';
import { tryWangRegion } from '../src/telescope/wang-region';
import { createWangScan, tryWangScan } from '../src/telescope/wang-scan';

const root = resolve(import.meta.dirname, '..');
const png = createRequire(import.meta.url)('upng-js');
const source = readFileSync(resolve(root, 'lib/noita-telescope-vm/data/wang_tiles/coalmine.png'));
const decoded = png.decode(Uint8Array.from(source).buffer);
const image = { width: decoded.width, height: decoded.height, data: new Uint8Array(png.toRGBA8(decoded)[0]) };
const claim = { bounds: [1, 1, 4, 2], chunks: new Set(['1,1', '2,1', '3,1', '4,1', '1,2', '3,2', '4,2']), contacts: true };
const position = () => ({ x: -157, y: 312 });
async function install() {
  const bytes = readFileSync(resolve(root, 'src/telescope/worldgen.wasm'));
  const active = await kernel.instantiateWorldKernel(Uint8Array.from(bytes).buffer);
  vi.spyOn(kernel, 'worldKernel').mockReturnValue(active);
  return active;
}
afterEach(() => vi.restoreAllMocks());

function generate(seed: number, masked = true) {
  return tryWangRegion(image, 205, 106, 1, 1, seed, 0, 0, false, { x: 142, len: 12 },
    false, false, undefined, undefined, masked ? { claim } : {});
}

function fixture(seed: number) {
  const expected = generate(seed, false)!.region;
  const mineContacts = minePathContacts(expected);
  maskUnclaimedChunks(expected.buffer, expected.width, claim.bounds, claim.chunks);
  const { region, prepared } = generate(seed)!;
  if (!prepared) throw Error('Missing live region');
  const { buffer } = region;
  expect(Buffer.from(buffer).equals(Buffer.from(expected.buffer))).toBe(true);
  expect(prepared.contacts).toEqual(mineContacts);
  const colors = new Set<number>();
  for (let i = 12 * region.width; i < buffer.length; i += 3) {
    const color = (buffer[i] << 16) | (buffer[i + 1] << 8) | buffer[i + 2];
    if (color && color !== 0xffffff && colors.size < 255) colors.add(color);
  }
  expect(colors.size).toBeGreaterThan(0);
  return { layer: { ...region, biomeName: 'mine', mineContacts }, receipt: prepared.receipt,
    markers: { mine: [...colors].map(color => ({ color })) } };
}

it('reads an already-masked plane once across memory growth and retains the transferable bytes', async () => {
  const active = await install();
  const { layer, markers, receipt } = fixture(195331);
  const preserved = layer.buffer.slice();
  active.memory.grow(1);
  const wrong = createWangScan(false, 'normal', markers, position)!;
  wrong.append({ ...layer, mapH: layer.mapH - 1 }, receipt);
  expect(wrong.finish()).toBeUndefined();
  const scan = createWangScan(false, 'normal', markers, position)!;
  scan.append(layer, receipt);
  const result = scan.finish()!;
  expect(result.rows.length).toBeGreaterThan(0);
  const stale = createWangScan(false, 'normal', markers, position)!;
  stale.append(layer, receipt);
  expect(stale.finish()).toBeUndefined();
  const copy = tryWangScan([layer], false, 'normal', markers, position)!;
  expect(result).toEqual(copy);
  generate(10);
  const transferred = structuredClone(layer, { transfer: [layer.buffer.buffer] });
  expect(Buffer.from(transferred.buffer).equals(Buffer.from(preserved))).toBe(true);
});

it('rejects a stale receipt even when the next region has identical dimensions', async () => {
  await install();
  const { layer, markers, receipt } = fixture(901);
  generate(108);
  const scan = createWangScan(false, 'normal', markers, position)!;
  scan.append(layer, receipt);
  expect(scan.finish()).toBeUndefined();
  expect(tryWangScan([layer], false, 'normal', markers, position)?.rows.length).toBeGreaterThan(0);
});

it('retains the contiguous-result path on older kernels and rejects out-of-bounds addresses', async () => {
  const active = await install();
  const prior: kernel.WorldKernel = { ...active };
  delete prior.wang_region_view;
  vi.mocked(kernel.worldKernel).mockReturnValue(prior);
  const old = generate(42);
  expect(old?.prepared).toBeUndefined();
  expect(old?.region.buffer.length).toBe(205 * 106 * 3);
  const view = active.wang_region_view as (...args: number[]) => number;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(kernel.worldKernel).mockReturnValue({ ...active, wang_region_view: (...args: number[]) => {
    const receipt = view(...args);
    new Uint32Array(active.memory.buffer, active.output_ptr() + active.output_len() - 4, 1)[0] = 0xffffffff;
    return receipt;
  } });
  expect(generate(42)).toBeUndefined();
  expect(warn).toHaveBeenCalledOnce();
});
