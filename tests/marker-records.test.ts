import { expect, it } from 'vitest';
import { MarkerRecords, restoreMarkers } from '../src/telescope/marker-records';
import { indexMarkerBounds } from '../src/telescope/marker-bounds';
import { packMarkerBatch, projectMarkerGroup, unpackMarkerBatch, type MarkerItem } from '../src/telescope/marker-projection';
import type { POI } from '../src/telescope/telescope-adapter';

it('transfers common enemy spawns losslessly while keeping custom fields and source indices', async () => {
  const spawn = { type: 'enemies', x: -0, y: -512, biome: 'rainforest', items: [
    { type: 'entity', x: 15.33, y: 19.71, entity: 'sheep' },
    { type: 'entity', x: -0.1, y: -51.24, entity: 'sheep' },
  ] };
  const roots: POI[] = [
    { type: 'item', item: 'heart', x: 20, y: 30 },
    spawn,
    { ...spawn, items: [{ ...spawn.items[0], ignore: true }] },
    { ...spawn, items: [{ ...spawn.items[0] }], originalBiome: 'rainforest_open', originalX: -51, originalY: 55 },
    { ...spawn, id: 'custom', clickOnly: true },
  ];
  const original = structuredClone(roots);
  const packed = packMarkerBatch(roots);
  if (Array.isArray(packed)) throw new Error('Expected packed enemies');
  expect(Object.keys(packed.raw)).toEqual(['0', '2', '4']);
  const decoded = unpackMarkerBatch(structuredClone(packed, { transfer: [packed.rows.buffer] }));
  expect(packed.rows.byteLength).toBe(0);
  expect(decoded).toStrictEqual(original);
  expect(roots).toStrictEqual(original);
  const sprite = { x: 0, y: 0, w: 16, h: 16 };
  const atlas = { 'enemy:sheep': sprite, 'item:heart_extrahp': sprite };
  const origins = new WeakMap<POI, POI>();
  const items = await projectMarkerGroup(decoded, -1, 35, atlas, false, undefined, origins);
  const records = new MarkerRecords();
  records.append(items, 0, 1, decoded, origins);
  const group = [roots[0], ...roots];
  const saved = records.finish([['-1,0', group.length]], indexMarkerBounds(new Float64Array(items.length * 4)));
  const restored = await restoreMarkers(saved, [['-1,0', group]], () => undefined);
  expect(restored.items).toStrictEqual(await projectMarkerGroup(roots, -1, 35, atlas, false));
  expect(restored.items[0].poi).toBe(roots[0]);
  expect((await projectMarkerGroup(decoded, -1, 35, atlas, true)).map(item => item.spriteKey))
    .toEqual(['item:heart_extrahp']);
});

it('keeps raw entity variants distinct and resolves them against each atlas', async () => {
  const path = 'data/entities/animals/miner_weak.xml';
  const roots = [{ type: 'enemies', x: 10, y: 20, biome: 'coalmine',
    items: [path, 'miner', path].map(entity => ({ type: 'entity', x: 10, y: 20, entity })) }];
  const sprite = { x: 0, y: 0, w: 14, h: 14 };
  const atlas = { 'enemy:miner': sprite, 'enemy:miner_weak': sprite };
  const keys = async (sprites: typeof atlas) => (await projectMarkerGroup(roots, 0, 35, sprites, false)).map(item => item.spriteKey);
  expect(await keys({ ...atlas, ['enemy:' + path]: sprite })).toEqual(['enemy:' + path, 'enemy:miner', 'enemy:' + path]);
  expect(await keys(atlas)).toEqual(['enemy:miner_weak', 'enemy:miner', 'enemy:miner_weak']);
});

it('keeps the root at offset zero and distinguishes sprite names from serialized layer arrays', async () => {
  const first: POI = { type: 'entity', entity: 'sheep', x: 5, y: 6 };
  const display = { ...first, label: 'projected' };
  const keys = ['enemy:sheep'];
  const name = JSON.stringify(keys);
  const item = (spriteKey: MarkerItem['spriteKey']): MarkerItem => ({
    poi: display, pw: 0, spriteKey, osdX: 5, osdY: 6, w: 7, h: 8,
  });
  const records = new MarkerRecords();
  const source = [item(name), item(keys), item(keys.slice()), item(name)];
  records.append(source, 0, 0, [first], new WeakMap([[display, first]]));
  const packed = records.finish([['0,0', 1]], indexMarkerBounds(new Float64Array(16)));
  expect(packed.sprites).toEqual([name, keys]);
  expect(packed.patches).toEqual([{ label: 'projected' }]);
  expect(packed.synthetic).toEqual([]);
  const restored = await restoreMarkers(packed, [['0,0', [first]]], () => undefined);
  expect(restored.items).toEqual(source);
});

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
