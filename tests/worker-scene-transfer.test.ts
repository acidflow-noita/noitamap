import { expect, it, vi } from 'vitest';
import { ParallelWorldWorkerPool } from '../src/telescope/pw-worker-pool';
import { packWorkerScenes, slimWorkerScene, unpackWorkerScenes } from '../src/telescope/worker-scene-transfer';

function sample(): any[] {
  const fixed = { key: 'general/altar', variantKey: 'biome=general', name: 'altar', backgroundArt: null,
    width: 18, height: 8, x: -0, y: 123.125, material: null, type: 'pixel_scene' };
  const random = { key: fixed.key, backgroundArt: null, name: 'altar', width: 18, height: 8,
    x: 512, y: -543.12, material: null, type: 'pixel_scene', variantKey: fixed.variantKey };
  const placements: any[] = Array.from({ length: 256 }, (_, i) => i % 2
    ? { ...random, biome: i % 3 ? 'the_sky' : 'the_end', x: i * 0.3125 } : { ...fixed });
  placements[1] = { ...fixed, biome: undefined };
  placements[3].originalX = 999;
  placements[5].imgElement = new Uint8Array(30);
  placements[7].future = placements[9].future = [{ data: 88 }];
  placements[11].material = 'water';
  placements[13].variantKey += '&f0bbee=abc123';
  placements[15].width = 63;
  placements[17] = null;
  return placements;
}

it('transfers independent scene placements with exact fields, order, precision and exceptions', () => {
  const input = sample(), prior = structuredClone(input);
  const packet = packWorkerScenes(input)!;
  expect(packet.packed.templates.length).toBeLessThan(10);
  const transfer = structuredClone(packet, { transfer: [packet.packed.sites.buffer] });
  expect(packet.packed.sites.byteLength).toBe(0);
  const out = unpackWorkerScenes(transfer.raw, transfer.packed)!;
  expect(out).toStrictEqual(prior.map(slimWorkerScene));
  expect(JSON.stringify(out)).toBe(JSON.stringify(prior.map(slimWorkerScene)));
  expect(out[0]).not.toBe(out[2]);
  expect(out[5]).not.toHaveProperty('imgElement');
  expect(out[7].future).toBe(out[9].future);
  expect(input).toStrictEqual(prior);
});

it('falls back for small or novel lists and rejects malformed packets', () => {
  expect(packWorkerScenes(sample().slice(0, 2))).toBeUndefined();
  expect(packWorkerScenes(sample().map((row, i) => ({ ...row, key: String(i) })))).toBeUndefined();
  const { raw, packed } = packWorkerScenes(sample())!;
  expect(unpackWorkerScenes([...raw, {}], packed)).toBeUndefined();
  expect(unpackWorkerScenes(raw.slice(1), packed)).toBeUndefined();
  expect(unpackWorkerScenes(raw, { ...packed, sites: packed.sites.slice(1) })).toBeUndefined();
  expect(unpackWorkerScenes(raw, { ...packed, sites: packed.sites.slice(3) })).toBeUndefined();
  for (const id of [-1, 0.125, Infinity, NaN, packed.templates.length + 1]) {
    packed.sites[0] = id;
    expect(unpackWorkerScenes(raw, packed)).toBeUndefined();
  }
});

it('restores the scene boundary before resolving a worker job and rejects a bad boundary', async () => {
  const worker = { postMessage: vi.fn(), terminate: vi.fn(), onmessage: null as any, onerror: null };
  const pool = new ParallelWorldWorkerPool(() => worker, 1);
  const rows = sample(), { raw, packed } = packWorkerScenes(rows)!;
  function send(surfaceSceneCount: number) {
    const response = pool.run({ fullPixels: true, pw: -1 });
    const { requestId, compactScenes } = worker.postMessage.mock.lastCall![0];
    expect(compactScenes).toBe(true);
    worker.onmessage({ data: { success: true, requestId, pw: -1, pois: [], pixelScenes: raw, packedScenes: packed, surfaceSceneCount } });
    return response;
  }
  try {
    const result = await send(170);
    expect(result.surfaceSceneCount).toBe(170);
    expect(result.pixelScenes).toStrictEqual(rows.map(slimWorkerScene));
    expect(result).not.toHaveProperty('packedScenes');
    await expect(send(rows.length + 1)).rejects.toThrow('Invalid packed PW scenes');
    expect(worker.terminate).toHaveBeenCalledOnce();
  } finally { pool.dispose(); }
});
