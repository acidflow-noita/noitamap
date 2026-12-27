import { describe, expect, it } from 'vitest';
import { assembleInventory, encodeInventory, sendInventoryPages, type WorldPacket } from '../src/telescope/world-inventory';
import { assignPoiIds } from '../src/telescope/poi-ids';
import { visitProjection } from '../src/telescope/spawn-projection';
import { InventoryEnemies, ProjectedMembers } from '../src/telescope/projected-members';
import { GenerationBudget } from '../src/telescope/parallel-pipeline';
import type { POI } from '../src/telescope/telescope-adapter';
import { projectCompiledSearch } from '../src/telescope/compiled-search';
import { getAllPOIsFlat } from '../src/telescope/poi-inventory';
import { POITextTable } from '../src/search/poi-text-index';
import { packScenePages, preparePageIDs, unpackGenerationPage, PAGE_ITEMS } from '../src/telescope/generation-page';

it('decodes early side packets but keeps the requested order for POIs, scenes and snapshot ports', async () => {
  const channels = Array.from({ length: 4 }, () => new MessageChannel());
  const packet = (pw: number): WorldPacket => ({
    pw, count: 1, pages: [[{ x: pw, y: 0, type: 'item', item: 'wand' }]],
    pixelScenes: [{ x: pw } as WorldPacket['pixelScenes'][number]], snapshot: channels[pw + 1].port1,
  });
  const seen: number[] = [];
  let complete!: (packet: WorldPacket) => void;
  const main = new Promise<WorldPacket>(resolve => { complete = resolve; });
  const side = packet(1);
  const pages = side.pages;
  let read = false;
  Object.defineProperty(side, 'pages', { get: () => { read = true; return pages; } });
  try {
    const building = assembleInventory([main, packet(-1), side], scenes => seen.push(scenes[0].x),
      undefined, { port: channels[3].port1, layers: 2 });
    await Promise.resolve();
    expect(read).toBe(true);
    expect(seen).toEqual([]);
    complete(packet(0));
    const built = await building;
    expect(seen).toEqual([0, -1, 1]);
    expect(Object.keys(built.poisByPW)).toEqual(['0,0', '-1,0', '1,0']);
    expect(built.read('1,0', 0)).toBe(pages[0]);
    for (const [i, slot] of [1, 0, 2].entries()) expect(built.snapshot?.worlds[i]).toBe(channels[slot].port1);
  } finally {
    for (const { port1, port2 } of channels) { port1.close(); port2.close(); }
  }
});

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
    const ids = pages.map(preparePageIDs);
    for (const bytes of ids) if (bytes) transfer.push(bytes.buffer);
    packets.push(structuredClone({ pw, count: rows.length, pages, pixelScenes: [], ids }, { transfer }));
  }
  const { signal } = new AbortController();
  await assignPoiIds(reference, signal);
  const result = await assembleInventory(packets, () => {}, signal);
  expect(result.poisByPW).toStrictEqual(reference);
  const name = (p: POI) => p.entity || p.item || p.type;
  const flat = getAllPOIsFlat({ poisByPW: reference }).map(poi => ({ ...poi, name: name(poi) }));
  const { pois, labels } = await projectCompiledSearch(result, name, signal);
  const repeats = labels.sources;
  expect(labels.uniqueRepeats).toBe(true);
  expect(pois).toStrictEqual(flat);
  expect(repeats.filter(i => i >= 0).length).toBeGreaterThan(5000);
  const projected = new POITextTable(), control = new POITextTable();
  pois.forEach((p, i) => {
    const text = { id: p.id, searchText: p.name! + ' ' + p.type };
    control.add(text);
    if (repeats[i] < 0 || !projected.repeat(p.id, repeats[i], labels.uniqueRepeats)) projected.add(text);
  });
  expect(projected.finish()).toEqual(control.finish());
  const visited: string[] = [];
  await sendInventoryPages(result, signal, (world, offset) => {
    visited.push([world, offset].join('/'));
    expect(result.read(world, offset)).toBe(result.read(world, offset));
  });
  expect(visited).toEqual(['0,0/0', '0,0/1024', '-1,0/0', '-1,0/1024', '1,0/0', '1,0/1024']);
});

it('checks custom links for collisions before skipping repeated creature lookups', async () => {
  const rows = Array.from({ length: 20 }, (_, i) => group(i, false));
  const conflict = 'd-d-pw_0_0_enemies_3_-2_3_item_entity_8_3_0';
  rows[6] = { type: 'chest', x: 1, y: 8, id: conflict };
  const { pages } = encodeInventory('0,0', rows);
  const world = await assembleInventory([{ pw: 0, count: rows.length, pages, pixelScenes: [] }], () => {});
  const { pois, labels } = await projectCompiledSearch(world, p => p.type, new AbortController().signal);
  expect(pois.filter(row => row.id === conflict)).toHaveLength(2);
  expect(labels.uniqueRepeats).toBe(false);
});

it('rejects incomplete worker link bytes without publishing partial POIs', async () => {
  const rows = Array.from({ length: 150 }, (_, i) => group(i, true));
  const { pages } = encodeInventory('0,0', rows);
  const ids = [preparePageIDs(pages[0])!.slice(0, -1)];
  await expect(assembleInventory([{ pw: 0, count: rows.length, pages, pixelScenes: [], ids }], () => {}))
    .rejects.toThrow('Invalid worker inventory page');
});

it('keeps custom link replacement semantics even when an earlier creature label is reused', () => {
  const index = new POITextTable();
  index.add({ id: 'pawn', searchText: 'sheep' });
  index.add({ id: 'pawn', searchText: 'book' });
  expect(index.repeat('second', 0)).toBe(false);
  index.add({ id: 'second', searchText: 'sheep' });
  expect(index.repeat('pawn', 2)).toBe(true);
  expect(index.finish()).toEqual({ texts: ['sheep', 'book'], groups: Int32Array.of(-1, -1, 0, 0) });
});

it('writes scene metadata in the existing page format without sending the image handles', () => {
  const world = '-1,0';
  const rows = Array.from({ length: PAGE_ITEMS + 1 }, (_, i) => ({
    key: 'mine/detail', name: 'detail', width: 12, height: 25, x: i - 17.5, y: -i,
    variantKey: i % 2 ? 'biome=mine' : undefined, imgElement: () => {},
  }));
  const packed = packScenePages({ [world]: rows })!.get(world)!;
  const copy = structuredClone(packed, { transfer: packed.map(p => p.data.buffer) });
  const restored = copy.flatMap(p => unpackGenerationPage(p, world, p.offset, Math.min(PAGE_ITEMS, rows.length - p.offset))!);
  expect(restored).toStrictEqual(rows.map(({ x, y, width, height, name, key, variantKey }) =>
    ({ x, y, width, height, name, key, variantKey: variantKey ?? '', imgData: null })));
  expect(packScenePages({ [world]: [{ x: 1, name: 'unexpected' }] })).toBeUndefined();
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

it('stops a unique label run when the source is invalid or replaced', () => {
  const table = new POITextTable();
  table.add({ id: 'first', searchText: 'item' });
  table.add({ id: 'first', searchText: 'wand' });
  expect(table.repeatRun([-1, -1, 0], 2, 3)).toBe(2);
  expect(table.repeatRun([-1, -1, 1, 1, -1, 1], 2, 6)).toBe(4);
  expect(table.finish().groups).toEqual(Int32Array.of(-1, 1, 1, 1));
});

it('retains projected member order, offsets and biome remaps through packed pages and a short raw tail', async () => {
  const indices = Uint32Array.of(3, 11, 11, 0x80000003, 2 << 16, 0, 0, 515, 0x80000403, (1 << 16) + 1, 0);
  const jitter = new Float32Array(indices.buffer);
  jitter[5] = 1.25; jitter[6] = -0.75; jitter[10] = 2.5;
  const input = {
    indices, slots: ['', 'vault'], species: ['sheep', 'rat'], biomes: ['snowcave', 'vault'],
    rows: Int32Array.of(~0, 91, -21, 0, 1, 201, 100, 1, 1, 312, -20, 0),
    compactEnemies: 'inventory' as const,
  };
  const rows: POI[] = [], reference: POI[] = [];
  for (let i = 0; i < 342; i++) {
    const shift = -35840 + i;
    visitProjection(input, 0, shift, 0, site => {
      expect(site.enemies).toBeUndefined();
      rows.push({ type: 'item', item: 'wand', x: site.x, y: site.y });
    }, group => rows.push(group));
    reference.push({
      type: 'enemies', items: [
        { type: 'entity', entity: 'sheep', x: shift + 97.25, y: -14.75 },
        { type: 'entity', entity: 'sheep', x: shift + 95.25, y: -16.75 },
      ], x: shift + 91, y: -21, biome: 'vault', originalBiome: 'snowcave', originalX: shift + 91, originalY: -21,
    }, { type: 'item', item: 'wand', x: shift + 201, y: 100 }, {
      type: 'enemies', items: [{ type: 'entity', entity: 'rat', x: shift + 319.5, y: -12.5 }],
      x: shift + 312, y: -20, biome: 'vault',
    });
  }
  const { pages, transfer } = encodeInventory('-1,0', rows);
  expect(pages).toHaveLength(2);
  expect(Array.isArray(pages[0])).toBe(false);
  expect(Array.isArray(pages[1])).toBe(true);
  const ids = pages.map(preparePageIDs);
  const packet = structuredClone({ pw: -1, count: rows.length, pages, ids, pixelScenes: [] }, { transfer });
  await assignPoiIds({ '-1,0': reference }, new AbortController().signal);
  const result = await assembleInventory([packet], () => {});
  expect(result.poisByPW['-1,0']).toStrictEqual(reference);
});

it('keeps a repeated native group aliased when the raw page fallback is required', () => {
  const group = new InventoryEnemies('rat', 1, Float32Array.of(0.25), 0, 17, 81, 'cave');
  const { pages } = encodeInventory('0,0', Array(64).fill(group));
  const raw = pages[0] as POI[];
  expect(Array.isArray(raw)).toBe(true);
  expect(raw[1]).toBe(raw[0]);
  expect(raw[0]).not.toBeInstanceOf(InventoryEnemies);
  expect(raw[0].items[0]).toMatchObject({ type: 'entity', entity: 'rat', x: 22.25, y: 86.25 });
  expect(raw[0].id).toBe('d-pw_0_0_enemies_17_81_0');
});
