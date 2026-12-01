import { describe, expect, it, vi } from 'vitest';
import { MoonForeground } from '../src/portals/suns/moon-foreground';

function fixture() {
  const terrain = { source: 'baked terrain' }, marker = { _isMarkerLayer: true };
  const items: object[] = [terrain, marker], handlers = new Set<() => void>();
  const world = {
    removeItem: vi.fn((item: object) => items.splice(items.indexOf(item), 1)),
    getItemCount: () => items.length, getItemAt: (index: number) => items[index],
    setItemIndex: vi.fn((item: object, index: number) => { items.splice(items.indexOf(item), 1); items.splice(index, 0, item); }),
    addHandler: vi.fn((_name: string, cb: () => void) => handlers.add(cb)),
    removeHandler: vi.fn((_name: string, cb: () => void) => handlers.delete(cb)),
  };
  const viewer = { addTiledImage: vi.fn(), addHandler: vi.fn(), removeHandler: vi.fn(), world };
  const foreground = new MoonForeground(viewer, ['sun', 'dark_sun']);
  const add = (item: object) => { items.push(item); handlers.forEach(cb => cb()); };
  function loaded(index: number) {
    const item = {}; add(item); viewer.addTiledImage.mock.calls[index][0].success({ item }); return item;
  }
  function moveTo(y: number) {
    foreground.update({ a: 1, b: 0, c: 0, d: 1, e: 0, f: -y }, 512, 512);
  }
  return { foreground, viewer, handlers, items, terrain, marker, add, loaded, moveTo };
}

describe('quest Moon foregrounds', () => {
  it('loads each native scene once on first intersection and keeps markers above it', async () => {
    const f = fixture();
    f.moveTo(0); expect(f.viewer.addTiledImage).not.toHaveBeenCalled();
    f.moveTo(-26112); f.moveTo(-26100); const first = f.loaded(0);
    f.moveTo(37512); const second = f.loaded(1);
    expect(f.viewer.addTiledImage.mock.calls.map(([options]) => options)).toEqual([
      expect.objectContaining({ x: 0, y: -26112, width: 512, tileSource: { type: 'image', url: expect.stringContaining('/moon.png'), buildPyramid: false } }),
      expect.objectContaining({ x: 0, y: 37512, width: 512, tileSource: { type: 'image', url: expect.stringContaining('/dark-moon.png'), buildPyramid: false } }),
    ]);
    expect(f.items).toEqual([f.terrain, first, second, f.marker]);
    const lateTerrain = { source: 'late world tiles' };
    f.add(lateTerrain);
    const lateMarker = { _isMarkerLayer: false }; f.add(lateMarker); lateMarker._isMarkerLayer = true;
    await Promise.resolve();
    expect(f.items).toEqual([f.terrain, lateTerrain, first, second, f.marker, lateMarker]);
    expect(f.viewer.addHandler).not.toHaveBeenCalled();
    f.foreground.destroy();
    expect(f.handlers.size).toBe(0);
    expect(f.items).toEqual([f.terrain, lateTerrain, f.marker, lateMarker]);
  });

  it('retries a failed foreground when the camera revisits its site', () => {
    const f = fixture(); f.moveTo(-26112);
    f.viewer.addTiledImage.mock.calls[0][0].error();
    f.moveTo(0); expect(f.viewer.addTiledImage).toHaveBeenCalledOnce();
    f.moveTo(-26112); expect(f.viewer.addTiledImage).toHaveBeenCalledTimes(2);
    f.loaded(1); f.moveTo(-26112); expect(f.viewer.addTiledImage).toHaveBeenCalledTimes(2);
    f.foreground.destroy();
  });

  it('disposes a late load after a quest-state change', () => {
    const f = fixture(); f.moveTo(37512); f.foreground.destroy(); const late = f.loaded(0);
    expect(f.viewer.world.removeItem).toHaveBeenCalledWith(late);
    expect(f.items).toEqual([f.terrain, f.marker]);
  });
});
