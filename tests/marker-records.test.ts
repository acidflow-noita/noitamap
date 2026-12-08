import { expect, it } from 'vitest';
import { MarkerRecords, restoreMarkers } from '../src/telescope/marker-records';
import { indexMarkerBounds } from '../src/telescope/marker-bounds';
import type { MarkerItem } from '../src/telescope/marker-projection';
import type { POI } from '../src/telescope/telescope-adapter';

it('restores references to the reloaded world, projected contents and synthetic portal targets in draw order', async () => {
  const child: POI = { type: 'entity', entity: 'sheep', x: 12, y: 34 };
  const root: POI = { type: 'enemies', x: 12, y: 34, items: [child] };
  const shifted = { ...child, x: 18, biome: 'coalmine', isHorde: true };
  const portal: POI = { type: 'item', item: 'portal', x: 100, y: 200 };
  const sprite = ['item:staff', 'item:tip'];
  const item = (poi: POI): MarkerItem => ({ poi, pw: -1, spriteKey: sprite, osdX: poi.x, osdY: poi.y - 3, w: 10, h: 8 });
  const records = new MarkerRecords();
  records.append([item(root), item(child), item(shifted)], 0, 1, [root], new WeakMap([[shifted, child]]));
  records.append([item(portal)], -1, 0, []);
  const bounds = indexMarkerBounds(new Float64Array(16));
  const saved = structuredClone(records.finish([['-1,0', 2]], bounds));
  const nextRoot = { ...root, items: [{ ...child, label: 'current' }] };
  const restored = await restoreMarkers(saved, [['-1,0', [portal, nextRoot]]], () => undefined);
  expect(restored.items[0].poi).toBe(nextRoot);
  expect(restored.items[1].poi).toBe(nextRoot.items[0]);
  expect(restored.items[2]).toEqual(item({ ...shifted, label: 'current' }));
  expect(restored.items[3]).toEqual(item(portal));
  await expect(restoreMarkers(saved, [['0,0', [portal, nextRoot]]], () => undefined)).rejects.toThrow('Marker groups differ');
});
