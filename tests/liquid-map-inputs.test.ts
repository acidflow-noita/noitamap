import Flatbush from 'flatbush';
import { describe, expect, it } from 'vitest';
import { capturedWaterMap } from '../src/liquids/capture-identity';
import { liquidMarkerExclusions } from '../src/liquids/marker-exclusions';
import { getTileData } from '../src/data_sources/tile_data';
import type { MarkerData } from '../src/telescope/poi-spatial-index';

describe('liquid map inputs', () => {
  const regular = { worldSize: 70, isNGP: false }, ngPlus = { worldSize: 64, isNGP: true };
  const nightmare = { worldSize: 64, isNGP: false, gameMode: 'nightmare' };
  it('matches each mode to the correct capture, independent of the procedural seed or DZI order', () => {
    expect(capturedWaterMap(regular)).toBe('dynamic-main-branch');
    expect(capturedWaterMap(ngPlus)).toBe('new-game-plus-dynamic-main-branch');
    expect(capturedWaterMap(nightmare)).toBe('nightmare-dynamic-main-branch');
    const current = getTileData('nightmare-dynamic-main-branch');
    expect(capturedWaterMap(nightmare, current.slice().reverse().map(v => ({ ...v, url: v.url + '?v=updated' }))))
      .toBe('nightmare-dynamic-main-branch');
    expect(capturedWaterMap(ngPlus, current)).toBeNull();
    expect(capturedWaterMap({ ...ngPlus, worldSize: 70 })).toBeNull();
  });
  it('rejects a missing or duplicated world, a moved crop, and an unreviewed capture', () => {
    const current = getTileData('dynamic-main-branch');
    for (const entries of [getTileData('regular-main-branch'), current.slice(0, 1), current.map(() => current[0]),
      current.map(v => ({ ...v, dziContent: v.dziContent.replace('-31744', '-31232') })),
      current.map(v => ({ ...v, url: v.url.replace('78633191', '123456') }))])
      expect(capturedWaterMap(regular, entries)).toBeNull();
  });
  it('protects sprite hotspots, compound images and rotated wands, skipping click-only landmarks', () => {
    const items = [
      { osdX: -10, osdY: 20, w: 8, h: 20, spriteKey: ['card', 'extra'], poi: {}, pw: 0 },
      { osdX: 50, osdY: 60, w: 8, h: 20, spriteKey: 'wand', poi: { isTaikasauva: true }, pw: 0 },
      { osdX: 0, osdY: 0, w: 12, h: 12, spriteKey: 'missing', poi: {}, pw: 0 },
    ];
    const index = new Flatbush(3); for (const item of items) index.add(item.osdX + 100, item.osdY + 100, item.osdX + 101, item.osdY + 101); index.finish();
    const data = { index, items, originX: -100, originY: -100,
      atlas: { card: { x: 0, y: 0, w: 8, h: 20, ox: 0, oy: 19 }, extra: { x: 8, y: 0, w: 12, h: 24 },
        wand: { x: 20, y: 0, w: 8, h: 20 } } } as unknown as MarkerData;
    expect(liquidMarkerExclusions(data, { x: -50, y: -50, width: 200, height: 200 })).toEqual([
      { x: -12, y: -1, width: 12, height: 24 }, { x: -12, y: -1, width: 16, height: 28 },
      { x: 38, y: 54, width: 24, height: 12 },
    ]);
    expect(liquidMarkerExclusions(data, { x: 1000, y: 1000, width: 256, height: 256 })).toEqual([]);
  });
});
