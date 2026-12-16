import { describe, expect, it } from 'vitest';
import { assembleInventory, encodeInventory, sendInventoryPages, type WorldPacket } from '../src/telescope/world-inventory';
import { assignPoiIds } from '../src/telescope/poi-ids';
import { ProjectedMembers } from '../src/telescope/projected-members';
import { GenerationBudget } from '../src/telescope/parallel-pipeline';
import type { POI } from '../src/telescope/telescope-adapter';

function group(x: number, native: boolean) {
  const members = new ProjectedMembers('sheep', 1 + x % 3, new Float32Array([0, 1.25, -1.75]), 0);
  const items = native ? members : members.expand(x, -2);
  return { type: 'enemies', items, x, y: -2, biome: 'mine' } as POI;
}

it('shares one ordered inventory across projection, publication and persistence', async () => {
  const reference: Record<string, POI[]> = {}, packets: WorldPacket[] = [];
  for (const pw of [0, -1, 1]) {
    const world = pw + ',0';
    const build = (native: boolean) => {
      const rows = Array.from({ length: 1031 }, (_, i) => group(i, native));
      rows[1] = { type: 'chest', x: -1, y: 0, items: [{ type: 'item', item: 'book', x: -1, y: 1 }] };
      rows[13] = { ...group(13, false), id: 'old-link' };
      rows[29] = { ...group(29, false), originalBiome: 'water', originalX: 30, originalY: 0 };
      return rows;
    };
    reference[world] = build(false);
    const rows = build(true);
    const { pages, transfer } = encodeInventory(world, rows);
    expect(Array.isArray(pages[0])).toBe(false);
    packets.push(structuredClone({ pw, count: rows.length, pages, pixelScenes: [] }, { transfer }));
  }
  const { signal } = new AbortController();
  await assignPoiIds(reference, signal);
  const result = await assembleInventory(packets, () => {}, signal);
  expect(result.poisByPW).toStrictEqual(reference);
  const visited: string[] = [];
  await sendInventoryPages(result, signal, (world, offset) => {
    visited.push([world, offset].join('/'));
    expect(result.read(world, offset)).toBe(result.read(world, offset));
  });
  expect(visited).toEqual(['0,0/0', '0,0/1024', '-1,0/0', '-1,0/1024', '1,0/0', '1,0/1024']);
});

it('rejects an incomplete, duplicated or cancelled world before binding its POIs', async () => {
  const packet: WorldPacket = { pw: -1, count: 1, pages: [[group(1, false)]], pixelScenes: [] };
  await expect(assembleInventory([{ ...packet, count: 2 }], () => {})).rejects.toThrow('Invalid worker inventory');
  await expect(assembleInventory([packet, packet], () => {})).rejects.toThrow('Incomplete world inventory');
  await expect(assembleInventory([packet], () => {}, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
});

describe('desktop generation budget', () => {
  it('shares the concurrency ceiling and backs off when input waits', () => {
    const budget = new GenerationBudget(32);
    expect(budget.edges + budget.helpers).toBe(9);
    budget.observe(45);
    expect(budget.edges + budget.helpers).toBe(8);
    budget.observe(4); budget.observe(5);
    expect(budget.edges + budget.helpers).toBe(8);
    budget.observe(6);
    expect(budget.edges + budget.helpers).toBe(9);
    const small = new GenerationBudget(4, 2);
    expect([small.edges, small.helpers]).toEqual([1, 0]);
  });
});
