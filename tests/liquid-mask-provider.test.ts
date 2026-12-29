import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { decodeLiquidMask } from '../src/liquids/mask-codec';
import { LiquidMaskIndex, cropLiquidMask, type MaskBounds } from '../src/liquids/mask-index';
const io = vi.hoisted(() => ({ paint: vi.fn(), crop: vi.fn(), destroy: vi.fn(), live: vi.fn(), settle: vi.fn(), solving: false }));
vi.mock('../src/liquids/simulation/mode', () => ({ get settleMaterials() { return io.solving; } }));
vi.mock('../src/liquids/mask-worker-client', () => ({ LiquidMaskWorkerClient: class {
  paint = io.paint; crop = io.crop; destroy = io.destroy; settle = io.settle;
} }));
vi.mock('../src/liquids/live-source', () => ({ createLiveLiquidSource: io.live }));
import { LiquidMaskProvider, supportsDragWindow } from '../src/liquids/mask-provider';
import { liquidDragWindow, liquidBoundsContain } from '../src/liquids/geometry';
import { LiveMaskWindow } from '../src/liquids/live-mask-window';
import { packOpeningBlocks, unpackOpeningBlocks } from '../src/liquids/opening-blocks';

it('leads a wide diagonal pan while preserving padded support and declining oversized views', () => {
  const current = { x: -1423, y: 1482, width: 1788, height: 921 };
  const prior = { ...current, x: current.x - 64, y: current.y - 49 };
  const next = liquidDragWindow(prior, current, supportsDragWindow);
  expect(liquidBoundsContain(next.view, { ...current, x: current.x + 256, y: current.y + 196 })).toBe(true);
  expect(liquidBoundsContain(next.view, next.needed)).toBe(true);
  expect(supportsDragWindow(next.view)).toBe(true);
  // The next pool crosses a block edge five frames into this drag.
  const entry = { ...current, x: -1185, y: 1458 };
  const lead = liquidDragWindow({ ...entry, x: entry.x - 75, y: entry.y - 48 }, entry, supportsDragWindow);
  expect(liquidBoundsContain(lead.view, { ...entry, x: entry.x + 375, y: entry.y + 240 })).toBe(true);
  const wide = { ...current, width: 3800 };
  expect(liquidDragWindow({ ...wide, x: wide.x + 100 }, wide, supportsDragWindow).view).toBe(wide);
});

const water = new LiquidMaskIndex(decodeLiquidMask(gunzipSync(readFileSync(
  new URL('../src/liquids/assets/holy-mountain-water.bin.gz', import.meta.url)))));
const captured = new LiquidMaskIndex(decodeLiquidMask(gunzipSync(readFileSync(
  new URL('../src/liquids/assets/static-mask.bin.gz', import.meta.url)))));
const view = { x: -600, y: 1380, width: 240, height: 140 };
const portal = { x: -950, y: 2518, width: 400, height: 225 };
const middle = { x: -17920, width: 35840 };
const sidecar = { url: 'https://daily.test/liquid-mask.bin', bytes: 123, sha256: 'a'.repeat(64) };
function wet(mask: typeof view & { pixels: Uint8Array }, x: number, y: number) {
  return x >= mask.x && x < mask.x + mask.width && y >= mask.y && y < mask.y + mask.height
    ? mask.pixels[(y - mask.y) * mask.width + x - mask.x] : 0;
}
beforeEach(() => {
  vi.clearAllMocks();
  io.solving = false;
  io.paint.mockImplementation(async (bounds: typeof view, [{ url }]) => {
    const pixels = new Uint8Array(bounds.width * bounds.height);
    if (url === sidecar.url) {
      // Simulate a sidecar overlapping the lower pool, including its dry holes.
      if (bounds.y === 1280) for (let y = 1402; y < 1480; y++)
        pixels.fill(255, (y - bounds.y) * bounds.width - 512 - bounds.x, (y - bounds.y) * bounds.width - 388 - bounds.x);
      else pixels[(2640 - bounds.y) * bounds.width - 759 - bounds.x] = 255;
    } else (url.includes('static-mask.bin.gz') ? captured : water).paint(pixels, bounds);
    return pixels;
  });
  io.crop.mockImplementation(async (bounds: any, pixels: Uint8Array, exclusions: any) => cropLiquidMask(pixels, bounds, exclusions));
});
afterEach(() => vi.restoreAllMocks());

describe('Holy Mountain water source', () => {
  it('keeps the exact lower pool, including dry holes, on static and old/new baked maps', async () => {
    const masks = [];
    for (const baked of [undefined, [middle], [{ ...middle, liquidMask: sidecar }]]) {
      const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', exclusions: () => [], baked });
      const mask = await provider.prepare(view, new AbortController().signal);
      expect(mask).toMatchObject({ complete: true, coverage: expect.objectContaining({ x: -768, y: 1280 }) });
      masks.push(mask); provider.destroy();
    }
    expect(masks[0]).toEqual(masks[1]); expect(masks[1]).toEqual(masks[2]);
    expect(io.live).not.toHaveBeenCalled();
    expect(io.paint).toHaveBeenCalledTimes(4);
    for (const [, sources] of io.paint.mock.calls.slice(0, 3)) {
      expect(sources).toHaveLength(1);
      expect(sources[0]).toMatchObject({ url: expect.stringContaining('holy-mountain-water.bin.gz'), bytes: expect.any(Number),
        sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    }
  });
  it.each([
    ['new-game-plus-dynamic-main-branch', 5, 7, '-ng-plus.bin.gz'],
    ['nightmare-dynamic-main-branch', 7, 5, '-nightmare.bin.gz'],
  ] as const)('loads the matching pool asset only at the captured rows for %s', async (capture, wet, dry, suffix) => {
    const provider = new LiquidMaskProvider({ capture, exclusions: () => [] });
    const box = (row: number) => ({ x: -32768 - 550, y: row * 512 + 400, width: 30, height: 20 });
    await provider.prepare(box(dry), new AbortController().signal);
    expect(io.paint).not.toHaveBeenCalled();
    await provider.prepare(box(wet), new AbortController().signal);
    expect(io.paint).toHaveBeenCalledOnce();
    expect(io.paint.mock.calls[0][1][0].url).toContain(suffix);
    provider.destroy();
  });
  it.each([
    { x: -500, y: 1300, width: 30, height: 20 }, // same aligned block, water still outside view
    { x: 526, y: 1943, width: 200, height: 200 }, // generated liquid
  ])('does no mask IO for unrelated central views at $x,$y', async bounds => {
    const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', exclusions: () => [] });
    expect(await provider.prepare(bounds, new AbortController().signal)).toBeNull();
    expect(io.paint).not.toHaveBeenCalled(); expect(io.live).not.toHaveBeenCalled();
    provider.destroy(); expect(io.destroy).not.toHaveBeenCalled();
  });
  it('uses the reviewed regular portal, cup, oil basin and distant lakes only after opening', async () => {
    const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', exclusions: () => [] });
    const signal = new AbortController().signal;
    expect(await provider.prepare(portal, signal, undefined, 'opening')).toBeNull();
    expect(io.paint).not.toHaveBeenCalled();
    const mask = (await provider.prepare(portal, signal))!;
    expect(io.paint.mock.calls[0][1][0]).toMatchObject({ url: expect.stringContaining('static-mask.bin.gz'),
      bytes: 435258, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect([2544, 2550, 2580, 2640, 2740].map(y => wet(mask, -760, y))).toEqual([0, 255, 255, 0, 255]);
    const oil = (await provider.prepare({ x: 585, y: 984, width: 367, height: 240 }, signal))!;
    expect([1008, 1010, 1198, 1199].map(y => wet(oil, 759, y))).toEqual([0, 255, 0, 0]);
    expect(wet(oil, 776, 1199)).toBe(255);
    for (const [x, y] of [[-4096, 13312], [-14848, 512]])
      expect(await provider.prepare({ x, y, width: 512, height: 512 }, signal)).not.toBeNull();
    provider.destroy();
  });
  it('removes only unpreserved baked overlaps, loading each visible sidecar once', async () => {
    const signal = new AbortController().signal;
    for (const liquidMask of [undefined, sidecar, { ...sidecar, preservesCapturedFluids: true }]) {
      const placement = { ...middle, liquidMask };
      const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', exclusions: () => [],
        baked: [placement, placement, { x: 17920, width: 35840, liquidMask: { ...sidecar, url: 'other-world' } }] });
      const mask = (await provider.prepare(portal, signal))!;
      expect(wet(mask, -760, 2550)).toBe(liquidMask && 'preservesCapturedFluids' in liquidMask ? 255 : 0);
      expect(wet(mask, -760, 2580)).toBe(255);
      expect(wet(mask, -759, 2640)).toBe(liquidMask ? 255 : 0);
      provider.destroy();
    }
    expect(io.paint).toHaveBeenCalledTimes(5);
  });
  it('does no mask IO for unsupported base maps', async () => {
    const provider = new LiquidMaskProvider({ capture: null, exclusions: () => [] });
    expect(await provider.prepare(view, new AbortController().signal)).toBeNull();
    expect(io.paint).not.toHaveBeenCalled(); provider.destroy();
  });
  it('reapplies marker exclusions and releases its worker', async () => {
    const exclusions = vi.fn(() => [] as typeof view[]);
    const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', exclusions });
    expect(await provider.prepare(view, new AbortController().signal)).not.toBeNull();
    exclusions.mockReturnValue([{ x: -768, y: 1280, width: 512, height: 256 }]);
    expect(await provider.prepare(view, new AbortController().signal)).toBeNull();
    expect(provider.stats().generatedPending).toBe(false);
    provider.destroy(); expect(io.destroy).toHaveBeenCalledOnce();
    expect(await provider.prepare(view, new AbortController().signal)).toBeNull();
    expect(io.paint).toHaveBeenCalledTimes(2);
  });
  it('rejects a cancelled crop instead of presenting stale water', async () => {
    let release!: (mask: any) => void;
    io.crop.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', exclusions: () => [] });
    const controller = new AbortController();
    const pending = provider.prepare(view, controller.signal);
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(io.crop).toHaveBeenCalledOnce());
    controller.abort(); release({ x: -520, y: 1420, width: 1, height: 1, pixels: new Uint8Array([255]) });
    await rejected; provider.destroy();
  });
});

describe('generated liquid windows', () => {
  it('restores whole source blocks for a partial crop, or rejects the entire bad record', () => {
    const b = { x: -16, y: 0, width: 32, height: 256 };
    const cells = new Uint16Array(256 * 256).fill(1023), mask = new Uint8Array(cells.length);
    cells.fill(1022, 31, 64);
    cells[0] = 0; mask[0] = mask[63] = mask[65535] = 255;
    const codes = new Map([['-256,0', cells], ['0,0', new Uint16Array(cells.length)]]);
    const tiles = new Map([['-256,0', mask], ['0,0', null]]);
    const runs = packOpeningBlocks(b, tiles, codes)!;
    const restored = unpackOpeningBlocks(b, runs)!;
    for (const [key, data] of codes) expect(restored.codes.get(key)?.every((v, i) => v === data[i])).toBe(true);
    expect(restored.tiles.get('-256,0')?.every((v, i) => v === mask[i])).toBe(true);
    expect(restored.tiles.get('0,0')).toBeNull();
    expect(unpackOpeningBlocks(b, runs.subarray(1))).toBeUndefined();
    tiles.delete('0,0');
    expect(packOpeningBlocks(b, tiles, codes)).toBeUndefined();
  });

  const generated = () => ({ seed: 1152407443, scenes: [], loadScene: vi.fn() });
  const camera = { x: -430, y: 1909, width: 850, height: 436 };
  type Block = { bounds: typeof view; pixels: Uint8Array };
  it('includes offscreen spill sources above lab floors and on both banks of an open altar', async () => {
    io.solving = true;
    io.live.mockResolvedValue({ preview: async () => true, paintBlocks: async () => true, stats: () => ({}) });
    io.settle.mockResolvedValue(undefined);
    const provider = new LiquidMaskProvider({ capture: null, generated, exclusions: () => [],
      labFloors: [{ x: -2560, y: 1024, chunk: 16 * 70 + 30 },
        { x: -3584, y: 1024, chunk: 16 * 70 + 28, sourceY: 0 }],
      liveBasins: new Map([['0,4568', { x: 0, y: 4568, width: 512, height: 300, name: 'altar', key: 'temple/altar_top' }]]) });
    await provider.prepare({ x: -2200, y: 1010, width: 120, height: 63 }, new AbortController().signal);
    const [b] = io.settle.mock.calls[0];
    expect(b.y).toBe(512);
    expect(b.y + b.height).toBeGreaterThan(1066);
    // Pan back from below. The visible floor is inside the cached margin
    // of the lower camera, so that camera must already have the source.
    await provider.prepare({ x: -2200, y: 1120, width: 120, height: 60 }, new AbortController().signal);
    const [lower] = io.settle.mock.calls.at(-1)!;
    expect(provider.readyFor({ x: -2200, y: 1010, width: 120, height: 63 })).toBe(true);
    expect(lower.y).toBe(512);

    // A second row of lab above the viewport can feed the same pool.
    await provider.prepare({ x: -3916, y: 496, width: 1001, height: 516 }, new AbortController().signal);
    const [tall] = io.settle.mock.calls.at(-1)!;
    expect(tall.y).toBe(0);
    expect(tall.y + tall.height).toBeGreaterThan(1066);

    // A narrow view normally ends at x=512. The feeder on the other
    // side of that boundary still drains into the visible bowl.
    const left = { x: 118, y: 4630, width: 104, height: 54 };
    await provider.prepare(left, new AbortController().signal);
    expect(io.settle.mock.calls.at(-1)![0]).toEqual({ x: -256, y: 4352, width: 1024, height: 512 });
    provider.destroy();
  });

  it('keeps the full view when GPU tile rounding alone would drop the material pass', async () => {
    io.solving = true;
    const lab = { x: -4698, y: 47, width: 2184, height: 1090 };
    const points = [[lab.x, lab.y], [-4096, 256], [lab.x + lab.width - 1, lab.y + lab.height - 1]];
    const paintBlocks = async (blocks: (Block & { cells: Uint16Array })[]) => {
      for (const { bounds: b, pixels, cells } of blocks) for (const [x, y] of points) {
        if (x < b.x || x >= b.x + 256 || y < b.y || y >= b.y + 256) continue;
        const i = (y - b.y) * 256 + x - b.x;
        pixels[i] = 255;
        cells[i] = 42;
      }
      return true;
    };
    io.live.mockResolvedValue({ preview: async () => true, paintBlocks, stats: () => ({}) });
    io.settle.mockResolvedValue(undefined);
    const provider = new LiquidMaskProvider({ capture: null, generated, exclusions: () => [] });
    const mask = (await provider.prepare(lab, new AbortController().signal))!;
    const [b, cells, , crop] = io.settle.mock.calls[0];
    expect((crop.width + 2) * (crop.height + 2)).toBeLessThanOrEqual(3_000_000);
    expect(liquidBoundsContain(crop, lab) && liquidBoundsContain(b, crop)).toBe(true);
    expect((b.width + 2) * (b.height + 2)).toBeLessThanOrEqual(1 << 22);
    const blocks = (r: MaskBounds) => [Math.floor(r.x / 256), Math.floor(r.y / 256),
      Math.ceil((r.x + r.width) / 256), Math.ceil((r.y + r.height) / 256)];
    expect(blocks(b)).toEqual(blocks(crop));
    for (const [x, y] of points) {
      expect(cells[(y - b.y) * b.width + x - b.x]).toBe(42);
      expect(wet(mask, x, y)).toBe(255);
    }
    provider.destroy();
  });
  it('adds the captured portal after the solve, without changing cached live edits or marker holes', async () => {
    io.solving = true;
    const upper = { ...portal, height: 132 }; // Keep lower rooms outside the solver margin.
    const signal = new AbortController().signal;
    const preview = vi.fn(async () => true);
    const clipCaptured = vi.fn();
    io.live.mockResolvedValue({ preview, clipCaptured, paintBlocks: async () => true, wet: (id: number) => id === 2 ? 255 : 0, stats: () => ({}) });
    io.settle.mockImplementation(async (bounds: typeof view) => ({
      pages: Uint16Array.of(1), edits: Uint32Array.of((2 << 22) | ((2640 - bounds.y) * bounds.width - 759 - bounds.x)),
    }));
    let holes: typeof view[] = [];
    const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', generated, exclusions: () => holes });
    expect(await provider.prepare(upper, signal, undefined, 'opening')).toBeNull();
    expect(io.paint).not.toHaveBeenCalled();
    expect(provider.readyFor(upper)).toBe(true);
    const progress = vi.fn();
    const mask = (await provider.prepare(upper, signal, progress))!;
    expect(progress.mock.calls[0][0]).toMatchObject({ x: -759, y: 2640, width: 1, height: 1, complete: false });
    expect(clipCaptured).toHaveBeenCalledOnce();
    expect(wet(mask, -760, 2550)).toBe(255);
    expect(wet(mask, -759, 2640)).toBe(255);
    holes = [{ x: -760, y: 2550, width: 2, height: 91 }];
    const cut = (await provider.prepare(upper, signal))!;
    expect(wet(cut, -760, 2550) + wet(cut, -759, 2640)).toBe(0);
    holes = [];
    io.paint.mockRejectedValueOnce(new Error('unavailable'));
    expect(await provider.prepare(upper, signal)).toMatchObject({ x: -759, y: 2640, width: 1, height: 1, complete: false });
    expect(io.settle).toHaveBeenCalledOnce();
    provider.destroy();
  });
  it('remembers an unchanged window only after a complete solve and clears the prior patch on return', async () => {
    const preview = vi.fn(async (_: typeof view, pages: Uint16Array) => !!pages);
    io.live.mockResolvedValue({ preview, paintBlocks: async () => true, complete: () => true, stats: () => ({}) });
    const live = new LiveMaskWindow({ ...generated(), preview });
    const signal = new AbortController().signal, area = { x: 0, y: 0, width: 256, height: 256 };
    const solve = vi.fn().mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ pages: new Uint16Array(), edits: new Uint32Array() })
      .mockResolvedValueOnce({ pages: Uint16Array.of(1), edits: new Uint32Array() });
    await live.read(area, signal, solve);
    await live.read(area, signal, solve);
    await live.read({ ...area, x: 256 }, signal, solve);
    expect(live.hasPreview).toBe(true);
    await live.read(area, signal, solve);
    expect(solve).toHaveBeenCalledTimes(3);
    expect(preview.mock.calls.at(-1)?.[1]).toHaveLength(0);
    expect(live.hasPreview).toBe(false);
    live.destroy();
  });
  it('restores matching wet cells and pages on return, and discards them with the generation', async () => {
    const preview = vi.fn(async (_: typeof view, pages: Uint16Array) => !!pages);
    const paintBlocks = vi.fn(async (blocks: Block[]) => {
      for (const { pixels } of blocks) for (let i = 0; i < 256 * 8; i++)
        pixels[i] = ((i >> 3) & (1 << (i & 7))) ? 255 : 0;
      return true;
    });
    io.live.mockResolvedValue({ preview, paintBlocks, wet: () => 255, stats: () => ({}) });
    const live = new LiveMaskWindow({ ...generated(), preview });
    const signal = new AbortController().signal;
    const area = { x: 0, y: 0, width: 256, height: 256 };
    const settle = vi.fn(async () => ({ pages: Uint16Array.of(1), edits: Uint32Array.of((2 << 22) | 5) }));
    const before = (await live.read(area, signal, settle))!;
    await live.read({ ...area, x: 256 }, signal, settle);
    await live.clearPreview(signal);
    const restored = (await live.read(area, signal, settle))!;
    expect(restored[5]).toBe(255);
    expect(restored.every((value, i) => value === before[i])).toBe(true);
    expect(live.stats().savedPreviewBytes).toBe(2 * (256 * 256 / 8 + 2));
    expect(preview.mock.calls.at(-1)?.[1]).toBe(preview.mock.calls[0][1]);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(paintBlocks).toHaveBeenCalledTimes(2);
    live.destroy();
    expect(live.restoreFor(area, { bounds: area, coverage: area })).toBeUndefined();
  });
  it('reads a pool across the last block without copying its offscreen mask onto the next row', async () => {
    const preview = async () => true;
    const paintBlocks = async (blocks: (Block & { cells: Uint16Array })[]) => {
      expect(blocks.length).toBeLessThanOrEqual(16);
      for (const block of blocks) if (block.bounds.x >= 1024) {
        block.pixels.fill(255); block.cells.fill(71);
      }
      return true;
    };
    io.live.mockResolvedValue({ preview, paintBlocks, stats: () => ({}) });
    const live = new LiveMaskWindow({ ...generated(), preview });
    const area = { x: -1328, y: 1344, width: 2304, height: 1296 };
    const settle = vi.fn(async (cells: Uint16Array, support: typeof area) => {
      expect((support.width + 2) * (support.height + 2)).toBeLessThanOrEqual(1 << 22);
      expect(cells[(1807 - support.y) * support.width + 1151 - support.x]).toBe(71);
      return { pages: Uint16Array.of(1), edits: new Uint32Array() };
    });
    expect(await live.read(area, new AbortController().signal, settle)).toBeNull();
    expect(settle).toHaveBeenCalledOnce();
    expect(live.stats().cachedBlocks).toBe(64);
    live.destroy();
  });
  it('limits a wide generated view to its center when the aligned animation mask is too large', async () => {
    io.solving = true;
    io.live.mockResolvedValue({ preview: async () => true, paintBlocks: async () => true, stats: () => ({}) });
    io.settle.mockResolvedValue({ pages: Uint16Array.of(1), edits: new Uint32Array() });
    const provider = new LiquidMaskProvider({ capture: null, generated, exclusions: () => [] });
    const signal = new AbortController().signal;
    // Shift along y so the enclosing 22 by 12 blocks exceed 16 Mi pixels.
    const wide = { x: -4124, y: -680, width: 5336, height: 2786 };
    expect(await provider.prepare(wide, signal, undefined, 'opening')).toBeNull();
    expect(await provider.prepare(wide, signal, undefined, 'materials')).toBeNull();
    expect(provider.readyFor(wide)).toBe(true);
    expect(io.settle).toHaveBeenCalledOnce();
    expect(io.settle.mock.calls[0][1].length).toBeLessThan(3_000_000);
    provider.destroy();
  });
  it('keeps a wide center separate from a close-up with the same grid and an offscreen spill', async () => {
    io.solving = true;
    io.live.mockResolvedValue({ preview: async () => true, paintBlocks: async () => true, stats: () => ({}) });
    io.settle.mockResolvedValue({ pages: Uint16Array.of(1), edits: new Uint32Array() });
    const provider = new LiquidMaskProvider({ capture: null, generated, exclusions: () => [] });
    const signal = new AbortController().signal;
    const wide = { x: 0, y: 1000, width: 3840, height: 2160 };
    const close = provider.navigationWindow(wide).focus;
    await provider.prepare(close, signal);
    expect(provider.readyFor(wide)).toBe(false);
    expect(provider.canRestore(wide)).toBe(false);
    await provider.prepare(wide, signal);
    const [, , , crop] = io.settle.mock.calls[0];
    expect(io.settle.mock.calls[1][0]).toEqual(crop);
    expect(io.settle.mock.calls[1][3]).toBeUndefined();
    expect(provider.readyFor(wide)).toBe(true);
    expect(provider.readyFor(close)).toBe(false);
    await provider.prepare(close, signal);
    await provider.prepare(wide, signal);
    expect(io.settle).toHaveBeenCalledTimes(2);
    provider.destroy();
  });
  it('restores a nearby return from saved coverage without using the gravity margin as a view', async () => {
    io.solving = true;
    const signal = new AbortController().signal;
    const preview = vi.fn(async (_: typeof view, pages: Uint16Array) => !!pages);
    io.live.mockResolvedValue({ preview, paintBlocks: async () => true, wet: () => 255, stats: () => ({}) });
    io.settle.mockImplementation(async (b: typeof view) => ({
      pages: Uint16Array.of(1), edits: Uint32Array.of((2 << 22) | (b.width * 300 + 310)),
    }));
    const provider = new LiquidMaskProvider({ capture: null, generated, exclusions: () => [] });
    const a = { x: -2265, y: 976, width: 224, height: 128 };
    const nearby = { ...a, x: -2402 };
    const before = (await provider.prepare(a, signal))!;
    await provider.prepare({ ...a, x: 138, y: 4562 }, signal);
    expect(provider.canRestore({ ...a, x: -2450 })).toBe(false);
    expect(provider.canRestore(nearby)).toBe(true);
    const after = (await provider.prepare(nearby, signal))!;
    expect(after).toEqual(before);
    expect(preview.mock.calls.at(-1)?.[1]).toBe(preview.mock.calls[0][1]);
    expect(io.settle).toHaveBeenCalledTimes(2);
    provider.destroy();
  });
  it('queries only visible pairs, reuses dry blocks and reapplies marker exclusions', async () => {
    const paintBlocks = vi.fn(async (blocks: Block[]) => {
      for (const { bounds, pixels } of blocks) if (bounds.x === -256 && bounds.y === 2048)
        pixels[(2210 - bounds.y) * 256 + (-176 - bounds.x)] = 255;
      return true;
    });
    io.live.mockResolvedValue({ paintBlocks, stats: () => ({}) });
    let excluded: typeof view[] = [];
    const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', generated, exclusions: () => excluded });
    const signal = new AbortController().signal;
    const first = await provider.prepare(camera, signal);
    expect(first).toMatchObject({ x: -176, y: 2210, width: 1, height: 1, complete: true });
    expect(io.paint).not.toHaveBeenCalled();
    expect(paintBlocks).toHaveBeenCalledTimes(6);
    expect(provider.stats()).toMatchObject({ cachedBlocks: 12, cachedBytes: 65536, generatedPending: false });
    excluded = [{ x: -176, y: 2210, width: 1, height: 1 }];
    expect(await provider.prepare(camera, signal)).toBeNull();
    expect(paintBlocks).toHaveBeenCalledTimes(6);
    expect(io.live).toHaveBeenCalledOnce();
    provider.destroy();
  });
  it('keeps both wet and dry cells inside the original Holy Mountain pool outlines', async () => {
    const paintBlocks = vi.fn(async (blocks: Block[]) => {
      for (const block of blocks) block.pixels.fill(255);
      return true;
    });
    io.live.mockResolvedValue({ paintBlocks, stats: () => ({}) });
    const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', generated, exclusions: () => [] });
    const mask = (await provider.prepare(view, new AbortController().signal))!;
    const sample = (x: number, y: number) => mask.pixels[(y - mask.y) * mask.width + x - mask.x];
    const pool = { x: -512, y: 1402, width: 124, height: 78 };
    const fixed = new Uint8Array(pool.width * pool.height);
    water.paint(fixed, pool);
    expect(fixed.includes(0) && fixed.includes(255)).toBe(true);
    expect(sample(-600, 1390)).toBe(255);
    const combined = fixed.map((_, i) => sample(pool.x + i % pool.width, pool.y + Math.floor(i / pool.width)));
    expect(combined).toEqual(fixed);
    provider.destroy();
  });
  it('bounds active work and the cache, and never starts a mask worker on dry terrain', async () => {
    const paintBlocks = vi.fn(async (blocks: Block[]) => {
      expect(blocks.length).toBeLessThanOrEqual(2);
      return true;
    });
    io.live.mockResolvedValue({ paintBlocks, stats: () => ({}) });
    const provider = new LiquidMaskProvider({ capture: null, generated, exclusions: () => [] });
    const signal = new AbortController().signal;
    const wide = { x: 0, y: 0, width: 256 * 8, height: 256 * 7 };
    expect(provider.snapshotReady(wide)).toBe(true);
    expect(provider.snapshotReady({ ...wide, height: 256 * 5 })).toBe(false);
    expect(await provider.prepare(wide, signal)).toBeNull();
    expect(io.live).not.toHaveBeenCalled();
    for (const x of [0, 2048]) expect(await provider.prepare({ ...wide, x, height: 256 * 5 }, signal)).toBeNull();
    expect(provider.stats()).toMatchObject({ cachedBlocks: 64, cachedBytes: 0, generatedPending: false });
    expect(io.paint).not.toHaveBeenCalled(); expect(io.crop).not.toHaveBeenCalled();
    provider.destroy();
  });
});
