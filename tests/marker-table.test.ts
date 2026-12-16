import { afterEach, expect, it, vi } from 'vitest';
import Flatbush from 'flatbush';
import { indexMarkerBounds } from '../src/telescope/marker-bounds';
import { MarkerRecords, restoreMarkers } from '../src/telescope/marker-records';
import { compileOverview } from '../src/telescope/marker-overview';
import { markerBuffers, markerTransfer, readMarkerTransfer } from '../src/telescope/marker-transfer';
import type { MarkerData, MarkerItem } from '../src/telescope/poi-spatial-index';
import type { POI } from '../src/telescope/telescope-adapter';
import { liquidMarkerExclusions } from '../src/liquids/marker-exclusions';

afterEach(() => vi.unstubAllGlobals());

it('preserves exact positions, parent IDs and child identities when transferring dense groups with custom POIs', () => {
  const world = '-1,0', offset = 256;
  const pois = Array.from({ length: 256 }, (_, i): POI => {
    if (i === 6) return { type: 'item', x: i, y: 84, item: 'heart', info: { custom: true } };
    const x = i - 0.75, y = i + 0.25;
    const id = 'd-pw_-1_0_enemies_' + Math.round(x) + '_' + Math.round(y) + '_' + (offset + i);
    const items = Array.from({ length: 1 + i % 3 }, (_, j) => ({
      type: 'entity', entity: i % 4 ? 'sheep' : 'ghost_crystal', x, y: y + j,
      id: 'd-' + id + '_item_entity_' + Math.round(x) + '_' + Math.round(y + j) + '_' + j,
    }));
    return { type: 'enemies', items, x, y, biome: 'coalmine', id };
  });
  const transfer = markerTransfer(pois, world, offset);
  const buffers = markerBuffers(transfer);
  expect(buffers).toHaveLength(2);
  const moved = structuredClone(transfer, { transfer: buffers });
  expect(buffers.every(b => b.byteLength === 0)).toBe(true);
  expect(readMarkerTransfer(moved, world, offset)).toStrictEqual(pois);
  expect(() => readMarkerTransfer(moved, '0,0', offset)).toThrow('Invalid marker transfer');
});

function fixture(length: number) {
  const records = new MarkerRecords();
  const items: MarkerItem[] = [], roots: POI[] = [];
  const rectangles = new Float64Array(length * 4);
  for (let i = 0; i < length; i++) {
    const poi = { type: 'entity', entity: 'sheep', x: i % 64 + .75, y: Math.floor(i / 64) - .5, isTaikasauva: i % 5 === 1 };
    const spriteKey = i % 13 === 0 ? '' : i % 3 === 0 ? ['enemy:sheep', 'item:heart'] : 'enemy:sheep';
    roots.push(poi);
    items.push({ poi, pw: 0, spriteKey, osdX: poi.x, osdY: poi.y, w: 14, h: 18 });
    rectangles.set([poi.x - 7, poi.y - 9, poi.x + 7, poi.y + 9], i * 4);
  }
  records.append(items, 0, 0, roots);
  const packed = records.finish([['0,0', length]], indexMarkerBounds(rectangles));
  return { items, roots, packed };
}

it('produces identical draw commands and liquid masks without materializing the whole item array', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
  vi.stubGlobal('OpenSeadragon', { TileSource: class {} });
  const [{ createMarkerTileSource }, { setSpoilerFree }] = await Promise.all([
    import('../src/telescope/marker-tile-source'), import('../src/spoiler-free'),
  ]);
  const { items, roots, packed } = fixture(4097);
  const projection = await restoreMarkers(packed, [['0,0', roots]], () => undefined);
  const { data, ...bounds } = projection.bounds;
  const common = { ...bounds, index: Flatbush.from(data), spritesheet: { naturalWidth: 128, naturalHeight: 128 } as HTMLImageElement,
    atlas: { 'enemy:sheep': {x: 1, y: 2, w: 9, h: 13, ox: 4, oy: 7}, 'item:heart': {x: 8, y: 15, w: 10, h: 12},
      'spell:_unidentified': {x: 3, y: 30, w: 15, h: 19} } };
  const reference: MarkerData = { ...common, items };
  const view: MarkerData = { ...common, table: projection.table, get items(): MarkerItem[] { throw Error('unexpected full marker read'); } };
  const a = createMarkerTileSource(reference), b = createMarkerTileSource(view);
  const turns = items.flatMap(({ poi }, i) => poi.isTaikasauva ? [i] : []);
  const { commands, offsets, rotated } = compileOverview(packed, common.atlas, turns);
  expect(rotated).toEqual(projection.table.rotated);
  expect(offsets).toHaveLength(items.length + 1);
  expect(offsets.at(-1)).toBe(commands.length);
  const vertices = new Float32Array(commands.length / 7 * 8);
  for (let i = 0; i < commands.length; i += 7) {
    const [sx, sy, w, h, x, y, turn] = commands.subarray(i, i + 7);
    vertices.set([x, y, w, h, sx, sy, turn ? -w : w, h], i / 7 * 8);
  }
  for (const hide of [false, true, false]) {
    setSpoilerFree(hide);
    const before = a.navigationBatch(), after = b.navigationBatch();
    if (!hide) expect(Buffer.compare(Buffer.from(vertices.buffer),
      Buffer.from(before.vertices.buffer, 0, before.vertices.byteLength))).toBe(0);
    expect(before.vertices.length).toBeGreaterThan(0);
    expect(Buffer.compare(Buffer.from(before.vertices.buffer, 0, before.vertices.byteLength),
      Buffer.from(after.vertices.buffer, 0, after.vertices.byteLength))).toBe(0);
  }
  a.destroy(); b.destroy();
  const window = { x: -69, y: -69, width: 6, height: 6 };
  expect(liquidMarkerExclusions(view, window)).toEqual(liquidMarkerExclusions(reference, window));
  expect(view.table!.at(252)).toStrictEqual(items[252]);
  expect(view.table!.at(252)?.poi).toBe(roots[252]);
  expect(view.table!.at(-1)).toBeUndefined();
  expect(view.table!.at(4097)).toBeUndefined();
  expect(projection.items[252]).toBe(view.table!.at(252));
  expect(projection.items).toHaveLength(items.length);
});

it('rejects missing roots, broken sprite references and truncated positions before drawing', async () => {
  const { roots, packed } = fixture(8);
  const check = () => restoreMarkers(packed, [['0,0', roots]], () => undefined);
  packed.references[2] = 10;
  await expect(check()).rejects.toThrow('Invalid marker reference');
  packed.references[2] = 0;
  packed.references[4] = 99999;
  await expect(check()).rejects.toThrow('Invalid marker reference');
  packed.coordinates = packed.coordinates.slice(1);
  await expect(check()).rejects.toThrow('Malformed marker records');
});

it('only materializes matching markers while retaining the original order and POI references', async () => {
  const { roots, packed } = fixture(4097);
  const { table } = await restoreMarkers(packed, [['0,0', roots]], () => undefined);
  const at = vi.spyOn(table, 'at');
  const hits = table.matching(poi => poi === roots[17] || poi === roots[3072]);
  expect(at.mock.calls).toEqual([[17], [3072]]);
  expect(hits[0].poi).toBe(roots[17]);
  expect(hits[1].poi).toBe(roots[3072]);
  expect(table.matching(() => false)).toEqual([]);
  expect(at).toHaveBeenCalledTimes(2);
  expect(table.at(17)).toBe(hits[0]);
});

it('filters child, projected and synthetic POIs with the same coordinates as the click handler', async () => {
  const child: POI = { type: 'wand', x: -4150, y: 400 };
  const parent: POI = { type: 'enemies', x: -4150, y: 400, items: [child] };
  const projected: POI = { ...child, x: -4100, y: 420, isTaikasauva: true };
  const extra: POI = { type: 'wand', x: 8900, y: 40 };
  const items = [child, projected, extra].map(poi => ({
    poi, pw: 0, spriteKey: 'wand:test', osdX: poi.x, osdY: poi.y - 5, w: 8, h: 24,
  }));
  const records = new MarkerRecords();
  records.append(items, 0, 0, [parent], new WeakMap([[projected, child]]));
  const packed = records.finish([['0,0', 1]], indexMarkerBounds(new Float64Array(12)));
  const { table } = await restoreMarkers(packed, [['0,0', [parent]]], () => undefined);
  const selected = table.matching(poi => poi.x > -4150);
  expect(selected).toStrictEqual(items.slice(1));
  expect(selected[0]).toBe(table.at(1));
  expect(selected[1].poi).toBe(extra);
  expect(table.matching(poi => poi === child)).toEqual([items[0]]);
});
