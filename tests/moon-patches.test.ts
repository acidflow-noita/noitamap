import { describe, expect, it, vi } from 'vitest';
import { MoonPatches } from '../src/portals/suns/moon-patches';

function fixture(baked = false) {
  const base = { source: 'captured background' };
  const live = { source: 'live Moon scene' };
  const marker = { _isMarkerLayer: true };
  const items: any[] = [base, live, marker];
  const handlers = new Set<() => void>();
  const viewer = { addTiledImage: vi.fn(), addHandler: vi.fn(), removeHandler: vi.fn(),
    world: { viewer: { tileCache: { getLoadedTilesFor: vi.fn().mockReturnValue([]) } },
    requestTileInvalidateEvent: vi.fn(),
    removeItem: vi.fn(item => { const i = items.indexOf(item); if (i >= 0) items.splice(i, 1); }),
    getItemCount: () => items.length, getItemAt: (index: number) => items[index],
    setItemIndex: vi.fn((item, index) => { items.splice(items.indexOf(item), 1); items.splice(index, 0, item); }),
    addHandler: vi.fn((_name: string, callback: () => void) => handlers.add(callback)),
    removeHandler: vi.fn((_name: string, callback: () => void) => handlers.delete(callback)),
  } }, failure = vi.fn();
  const patches = new MoonPatches(viewer, failure, baked);
  const add = (item: any) => { items.push(item); handlers.forEach(callback => callback()); };
  return { viewer, failure, patches, items, base, live, marker, handlers, add, loaded(index = 0) {
    const item = { setOpacity: vi.fn() }; add(item);
    viewer.addTiledImage.mock.calls[index][0].success({ item }); return item;
  } };
}
describe('Moon replacement patches', () => {
  it('uses the upper Moon silhouette and the lower Hell artwork below markers', () => {
    const f = fixture(); expect(f.viewer.addTiledImage).not.toHaveBeenCalled();
    f.patches.show(['sun', 'dark_sun']); const sun = f.loaded(), dark = f.loaded(1);
    const [first, second] = f.viewer.addTiledImage.mock.calls.map(call => call[0]);
    expect(first).toMatchObject({ x: 0, y: -26112, width: 512, opacity: 0, blendTime: 0 });
    expect(second).toMatchObject({ x: 0, y: 37512, width: 512, opacity: 0 });
    expect(first.tileSource.url).toContain('upper-moon-mask.png');
    expect(second.tileSource.url).toContain('dark-sun-hell.png');
    expect(first.tileSource).toMatchObject({ type: 'image', buildPyramid: false });
    expect(f.items).toEqual([f.base, f.live, sun, dark, f.marker]);
    expect(sun.setOpacity).toHaveBeenLastCalledWith(1);
    f.patches.show(['dark_sun']); expect(sun.setOpacity).toHaveBeenLastCalledWith(0);
    expect(dark.setOpacity).toHaveBeenLastCalledWith(1);
    const orders = f.viewer.world.setItemIndex.mock.calls.length;
    f.patches.show(['dark_sun']);
    expect(f.viewer.addTiledImage).toHaveBeenCalledTimes(2);
    expect(f.viewer.world.setItemIndex).toHaveBeenCalledTimes(orders);
    f.patches.destroy(); expect(f.items).toEqual([f.base, f.live, f.marker]);
    expect(f.handlers.size).toBe(0);
  });
  it('matches baked background colors while retaining the same native texture geometry', () => {
    const f = fixture(true); f.patches.show(['dark_sun']);
    expect(f.viewer.addTiledImage.mock.calls[0][0]).toMatchObject({ x: 0, y: 37512, width: 512,
      tileSource: { url: expect.stringContaining('dark-sun-hell-baked.png'), buildPyramid: false } });
    f.patches.destroy();
  });
  it('clears the upper Moon in baked samples before scaling and restores cached tiles when hidden', async () => {
    const f = fixture(true);
    const source = { __bakedDzi: true, dimensions: { x: 35840 }, getLevelScale: (level: number) => 2 ** (level - 17) };
    const item = { source, getBoundsNoRotate: () => ({ x: -17920, y: -31744, width: 35840 }) };
    const overview = { tiledImage: item, level: 11, bounds: { x: 0, y: 0 }, sourceBounds: { width: 514, height: 514 } };
    const overlap = { ...overview, level: 17, bounds: { x: (36 * 512 - 2) / 35840, y: (11 * 512 - 2) / 35840 } };
    const far = { ...overview, bounds: { x: 1, y: 0 } };
    const capture = { ...overview, tiledImage: { ...item, source: { ...source, __bakedDzi: false } } };
    const subpixel = { ...overview, level: 7 };
    f.viewer.world.viewer.tileCache.getLoadedTilesFor.mockReturnValue([overview, overlap, far, capture, subpixel]);
    f.patches.show(['sun']); f.loaded();
    const invalidate = f.viewer.world.requestTileInvalidateEvent;
    expect(invalidate).toHaveBeenCalledExactlyOnceWith([overview, overlap], expect.any(Number), true);
    const handler = f.viewer.addHandler.mock.calls[0][1];
    const ctx = { clearRect: vi.fn() }, getData = vi.fn().mockResolvedValue(ctx);
    for (const tile of [overview, overlap, far, capture, subpixel])
      await handler({ tile, getData, outdated: () => false });
    expect(getData).toHaveBeenCalledTimes(2);
    expect(ctx.clearRect.mock.calls).toEqual([[280, 88, 8, 8], [-510, 2, 512, 512]]);
    f.patches.show(['dark_sun']);
    expect(f.viewer.removeHandler).toHaveBeenCalledWith('tile-invalidated', handler);
    expect(invalidate).toHaveBeenCalledTimes(2);
    f.patches.show(['sun']); f.patches.destroy();
    expect(invalidate).toHaveBeenCalledTimes(4);
  });
  it('covers late baked terrain but never hides a newly rebuilt POI layer', async () => {
    const f = fixture(); f.patches.show(['sun', 'dark_sun']); const sun = f.loaded(), dark = f.loaded(1);
    const baked = { source: 'daily/map.dzi' }; f.add(baked);
    const marker: any = {}; f.add(marker);
    marker._isMarkerLayer = true; // assigned by OSD success after add-item
    await Promise.resolve();
    expect(f.items).toEqual([f.base, f.live, baked, sun, dark, f.marker, marker]);
    f.patches.destroy();
  });
  it('does not resurrect a patch after culling, changing unlocks or tearing down', async () => {
    const f = fixture(); f.patches.show(['sun']); f.patches.show([]);
    const hidden = f.loaded(); expect(hidden.setOpacity).not.toHaveBeenCalled();
    f.patches.show(['dark_sun']); f.patches.destroy();
    const late = f.loaded(1); await Promise.resolve();
    expect(late.setOpacity).not.toHaveBeenCalled(); expect(f.items).toEqual([f.base, f.live, f.marker]);
    f.viewer.addTiledImage.mock.calls[1][0].error(); expect(f.failure).not.toHaveBeenCalled();
  });
});
