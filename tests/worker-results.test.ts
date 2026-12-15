import { expect, it, vi } from 'vitest';
import { packWorldPOIs, unpackWorldPOIs } from '../src/telescope/worker-results';
import { ParallelWorldWorkerPool } from '../src/telescope/pw-worker-pool';
import { ProjectedMembers } from '../src/telescope/projected-members';

function fixture(): any[] {
  return Array.from({ length: 170 }, (_, i) => {
    const x = i * 500 - 17218, y = i - 1849;
    const items = Array.from({ length: i % 4 }, (_, j) => ({
      type: 'entity', entity: j === 0 ? 'miner' : 'zombie_weak', x: x + 3.247829338 + j, y: y - 0.69647462,
    }));
    const biome = 'coalmine';
    if (i % 9 === 3) return { type: 'wand', cards: ['OTHER'], x, y, tags: new Uint8Array([1, 2]) };
    return i % 2 === 0 ? { type: 'enemies', items, x, y, biome }
      : { type: 'enemies', items, x, y, biome, originalBiome: 'coalmine_alt', originalX: x - 13, originalY: y + 26 };
  });
}

it('sends the native offsets directly and keeps remapped metadata and member order', () => {
  const input = fixture();
  const previous = structuredClone(input);
  const offsets = Float32Array.of(99, -3.753, 1.25, -0, 77);
  for (const i of [1, 2]) {
    const row = input[i];
    row.items = new ProjectedMembers('bat', 3, offsets, 1);
    previous[i].items = Array.from(offsets.slice(1, 4), delta =>
      ({ type: 'entity', entity: 'bat', x: row.x + 5 + delta, y: row.y + 5 + delta }));
  }
  const packet = packWorldPOIs(input)!;
  expect(input[1].items).toBeInstanceOf(ProjectedMembers);
  const { raw, packed } = structuredClone(packet, { transfer: [packet.packed.numbers.buffer] });
  expect(JSON.stringify(unpackWorldPOIs(raw, packed))).toBe(JSON.stringify(previous));
  expect(offsets.byteLength).toBe(20);
});

it('materializes native groups for small, aliased and overflowing worker replies', () => {
  const row = () => ({ type: 'enemies', items: new ProjectedMembers('rat', 1, Float32Array.of(0.75), 0),
    x: 10, y: 15, biome: 'vault' });
  const small = [row()];
  expect(packWorldPOIs(small)).toBeUndefined();
  expect(small[0].items).toStrictEqual([{ type: 'entity', entity: 'rat', x: 15.75, y: 20.75 }]);
  const aliased = fixture();
  aliased[1] = row();
  aliased.push({ type: 'quest', target: aliased[1] });
  expect(packWorldPOIs(aliased)).toBeUndefined();
  expect(aliased.at(-1).target.items).toStrictEqual(small[0].items);
  const large = Array.from({ length: 100 }, row);
  for (let i = 80; i < large.length; ++i)
    large[i].items = new ProjectedMembers('bat', 16, new Float32Array(16), 0);
  const { raw, packed } = packWorldPOIs(large)!;
  expect(raw.length).toBeGreaterThan(0);
  expect(raw.every(group => Array.isArray(group.items))).toBe(true);
  expect(unpackWorldPOIs(raw, packed)?.at(-1)?.items).toHaveLength(16);
});

it('transfers grouped enemy rows in order with full precision, keeping special records intact', () => {
  const input = fixture();
  input[1].x = -0;
  input[4].items = [{ type: 'wand', x: 12, y: 3, cards: ['DOUBLE'] }];
  input[6].items[0].drop = { type: 'item', item: 'spell' };
  input[8].extra = {};
  input[10].items.name = 'custom';
  const before = structuredClone(input);
  const encoded = packWorldPOIs(input)!;
  expect(encoded.raw.length).toBeLessThan(input.length / 3);
  const transfer = structuredClone(encoded, { transfer: [encoded.packed.numbers.buffer] });
  expect(encoded.packed.numbers.byteLength).toBe(0);
  const result = unpackWorldPOIs(transfer.raw, transfer.packed);
  expect(result).toStrictEqual(before);
  expect(JSON.stringify(result)).toBe(JSON.stringify(before));
  expect(input).toStrictEqual(before);
});

it('leaves small, uncommon and aliased POI graphs on the native path', () => {
  expect(packWorldPOIs(fixture().slice(0, 6))).toBeUndefined();
  expect(packWorldPOIs(Array.from({ length: 150 }, () => ({ type: 'wand' })))).toBeUndefined();
  for (const key of ['row', 'child', 'items', 'nested']) {
    const input = fixture();
    if (key === 'row') input.push(input[1]);
    if (key === 'items') input[2].items = input[1].items;
    if (key === 'child') input[2].items.push(input[1].items[0]);
    if (key === 'nested') input.push({ type: 'quest', items: [{ reward: input[1].items[0] }] });
    expect(packWorldPOIs(input)).toBeUndefined();
  }
});

it('rejects truncated rows, unknown names, incomplete side records and invalid counts', () => {
  const { raw, packed } = packWorldPOIs(fixture())!;
  expect(unpackWorldPOIs(raw, { ...packed, numbers: packed.numbers.subarray(0, -1) })).toBeUndefined();
  expect(unpackWorldPOIs(raw, { ...packed, names: [] })).toBeUndefined();
  expect(unpackWorldPOIs(raw.slice(1), packed)).toBeUndefined();
  expect(unpackWorldPOIs(raw, { ...packed, count: Number.MAX_SAFE_INTEGER })).toBeUndefined();
  for (const wrong of [0.5, -1, Infinity, 0xffffff]) {
    const { raw, packed } = packWorldPOIs(fixture())!;
    packed.numbers[3] = wrong;
    expect(unpackWorldPOIs(raw, packed)).toBeUndefined();
  }
});

it('decodes only the matching worker response and retires a slot on invalid data', async () => {
  const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null as any, onerror: null };
  const pool = new ParallelWorldWorkerPool(() => worker, 1);
  const input = fixture();
  const { raw, packed } = packWorldPOIs(input)!;
  try {
    const send = () => {
      const response = pool.run({ fullPixels: true, pw: -1 });
      const { requestId, compactEnemies } = worker.postMessage.mock.lastCall![0];
      expect(compactEnemies).toBe(true);
      worker.onmessage({ data: { requestId, success: true, pw: -1, pois: raw, pixelScenes: [], packedEnemies: packed } });
      return response;
    };
    const result = await send();
    expect(result.pois).toStrictEqual(input);
    expect(result).not.toHaveProperty('packedEnemies');
    packed.numbers[0] = 0xffffff;
    await expect(send()).rejects.toThrow('Invalid packed PW enemies');
    expect(worker.terminate).toHaveBeenCalledOnce();
  } finally { pool.dispose(); }
});
