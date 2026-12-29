import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { decodeLiquidMask } from '../src/liquids/mask-codec';
import { LiquidMaskIndex, cropLiquidMask } from '../src/liquids/mask-index';
const io = vi.hoisted(() => ({ paint: vi.fn(), crop: vi.fn(), destroy: vi.fn(), live: vi.fn() }));
vi.mock('../src/liquids/mask-worker-client', () => ({ LiquidMaskWorkerClient: class {
  paint = io.paint; crop = io.crop; destroy = io.destroy;
} }));
vi.mock('../src/liquids/live-source', () => ({ createLiveLiquidSource: io.live }));
import { LiquidMaskProvider } from '../src/liquids/mask-provider';
import { LiveMaskWindow } from '../src/liquids/live-mask-window';

const water = new LiquidMaskIndex(decodeLiquidMask(gunzipSync(readFileSync(
  new URL('../src/liquids/assets/holy-mountain-water.bin.gz', import.meta.url)))));
const view = { x: -600, y: 1380, width: 240, height: 140 };
beforeEach(() => {
  vi.clearAllMocks();
  io.paint.mockImplementation(async (bounds: any) => {
    const pixels = new Uint8Array(bounds.width * bounds.height); water.paint(pixels, bounds); return pixels;
  });
  io.crop.mockImplementation(async (bounds: any, pixels: Uint8Array, exclusions: any) => cropLiquidMask(pixels, bounds, exclusions));
});
afterEach(() => vi.restoreAllMocks());

describe('Holy Mountain water source', () => {
  it('returns the same complete water mask for live, old baked and sidecar-equipped maps, without generation or sidecar requests', async () => {
    const masks = [];
    for (const extras of [{ live: { seed: 42, scenes: [], loadScene: vi.fn() } },
      { baked: [{ pw: 0 }] }, { baked: [{ pw: 0, liquidMask: { url: 'https://daily.test/liquid-mask.bin' } }] }]) {
      const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', exclusions: () => [], ...extras });
      const mask = await provider.prepare(view, new AbortController().signal);
      expect(mask).toMatchObject({ complete: true, coverage: expect.objectContaining({ x: -768, y: 1280 }) });
      masks.push(mask); provider.destroy();
    }
    expect(masks[0]).toEqual(masks[1]); expect(masks[1]).toEqual(masks[2]);
    expect(io.live).not.toHaveBeenCalled();
    for (const [, sources] of io.paint.mock.calls) {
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
    { x: 585, y: 984, width: 367, height: 240 }, // upper basin and portal cup
    { x: 526, y: 1943, width: 200, height: 200 }, // generated liquid
    { x: -4096, y: 13312, width: 512, height: 512 }, // lava lake
    { x: -14848, y: 512, width: 512, height: 512 }, // captured lake
  ])('does no mask IO for other liquids at $x,$y', async bounds => {
    const provider = new LiquidMaskProvider({ capture: 'dynamic-main-branch', exclusions: () => [] });
    expect(await provider.prepare(bounds, new AbortController().signal)).toBeNull();
    expect(io.paint).not.toHaveBeenCalled(); expect(io.live).not.toHaveBeenCalled();
    provider.destroy(); expect(io.destroy).not.toHaveBeenCalled();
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
  const generated = () => ({ seed: 1152407443, scenes: [], loadScene: vi.fn() });
  const camera = { x: -430, y: 1909, width: 850, height: 436 };
  type Block = { bounds: typeof view; pixels: Uint8Array };
  it('restores matching wet cells and pages on return, and discards them with the generation', async () => {
    const preview = vi.fn(async (_: typeof view, pages: Uint16Array) => !!pages);
    const paintBlocks = vi.fn(async () => true);
    io.live.mockResolvedValue({ preview, paintBlocks, wet: () => 255, stats: () => ({}) });
    const live = new LiveMaskWindow({ ...generated(), preview });
    const signal = new AbortController().signal;
    const area = { x: 0, y: 0, width: 256, height: 256 };
    const settle = vi.fn(async () => ({ pages: Uint16Array.of(1), edits: Uint32Array.of((2 << 22) | 5) }));
    await live.read(area, signal, settle);
    await live.read({ ...area, x: 256 }, signal, settle);
    await live.clearPreview(signal);
    expect((await live.read(area, signal, settle))?.[5]).toBe(255);
    expect(preview.mock.calls.at(-1)?.[1]).toBe(preview.mock.calls[0][1]);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(paintBlocks).toHaveBeenCalledTimes(2);
    live.destroy();
    expect(live.canRestore(area)).toBe(false);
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
