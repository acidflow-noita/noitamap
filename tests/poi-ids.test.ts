import { afterEach, expect, it, vi } from 'vitest';
import { assignPoiIds } from '../src/telescope/poi-ids';
import type { POI } from '../src/telescope/telescope-adapter';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('keeps shared paths through named containers and assigns only missing IDs', async () => {
  const leaf: POI = { type: 'item', item: 'wand', x: -10.6, y: 25.5 };
  const saved = Object.freeze({ type: 'entity', x: 3, y: 4, id: 'saved-entity' });
  const owner = Object.freeze({ type: 'shop', x: 10, y: 25, id: 'saved-container', items: [saved, leaf] });
  const group: POI = { type: 'enemies', x: -38000.1, y: -5.8, items: [saved, owner] };
  const loot: POI = { type: 'item', item: 'potion', x: 12.3, y: -7.1 };
  const chest: POI = { type: 'chest', x: 12.5, y: -9.5, items: [saved, loot] };
  const worlds = { '-1,1': [saved, group], '0,0': [chest] };
  await assignPoiIds(worlds, new AbortController().signal);
  expect(group.id).toBe('d-pw_-1_1_enemies_-38000_-6_1');
  expect(leaf.id).toBe('d-saved-container_item_item_-11_26_1');
  expect(chest.id).toBe('d-pw_0_0_chest_13_-9_0');
  expect(loot.id).toBe('d-d-pw_0_0_chest_13_-9_0_item_item_12_-7_1');
  const previous = structuredClone(worlds);
  await assignPoiIds(worlds, new AbortController().signal);
  expect(worlds).toStrictEqual(previous);
});

it('stops between batches when another request takes over during a yield', async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(10);
  const controller = new AbortController();
  const records: POI[] = Array.from({ length: 200 }, (_, x) => ({ type: 'item', x, y: 0 }));
  const assigning = assignPoiIds({ '0,0': records }, controller.signal);
  expect(records[63].id).toBe('d-pw_0_0_item_63_0_63');
  expect(records[64].id).toBeUndefined();
  expect(clock).toHaveBeenCalledTimes(3);
  controller.abort();
  const failure = expect(assigning).rejects.toHaveProperty('name', 'AbortError');
  await vi.runAllTimersAsync();
  await failure;
  expect(records[64].id).toBeUndefined();
});

it('offers stable complete pages in world order including a partial last page', async () => {
  const group = (n: number): POI[] => Array.from({ length: n }, (_, x) => ({
    type: 'enemies', x, y: 1, items: [{ type: 'entity', entity: 'sheep', x, y: 1 }],
  }));
  const worlds: Record<string, POI[]> = { '0,0': group(1025), '-1,0': [], '1,0': group(1024) };
  const delivered: string[] = [];
  await assignPoiIds(worlds, new AbortController().signal, (world, offset) => {
    const page = worlds[world].slice(offset, offset + 1024);
    expect(page.every(p => p.id && p.items![0].id)).toBe(true);
    expect(worlds[world][offset + 1024]?.id).toBeUndefined();
    delivered.push([world, offset, page.length].join('/'));
  });
  expect(delivered).toEqual(['0,0/0/1024', '0,0/1024/1', '1,0/0/1024']);
});
