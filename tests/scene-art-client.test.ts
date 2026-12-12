import { afterEach, expect, it, vi } from 'vitest';
import { SceneArtPool } from '../src/telescope/scene-art-client';
import type { ArtRequest } from '../src/telescope/scene-art-client';

const settings = { layers: { background: true, visual: true, mid: true }, layerOverrides: {} };
const room = { name: 'shop', key: 'vault/shop', width: 8, height: 9, variantKey: 'biome=vault',
  x: -303, y: 171, imgElement: new Uint8Array(8 * 9 * 4) };
function setup(count = 2) {
  const slots = Array.from({ length: count }, () => {
    const sent: ArtRequest[] = [];
    const slot = {
      sent, terminate: vi.fn(), onmessage: vi.fn(),
      postMessage(message: ArtRequest) { sent.push(message); },
      reply(i: number) {
        const bitmap = { close: vi.fn() };
        slot.onmessage({ data: { id: sent[i].id, result: { bitmap } } });
        return bitmap;
      },
    };
    return slot;
  });
  let i = 0;
  const pool = new SceneArtPool(count, () => slots[i++] as unknown as Worker);
  return { pool, slots };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it('bounds outstanding art and routes out-of-order replies by job without cloning source pixels', async () => {
  const { pool, slots: [a, b] } = setup();
  const pending = Array.from({ length: 9 }, (_, i) => pool.paint(room, i, settings, () => true));
  expect([a.sent.length, b.sent.length]).toEqual([4, 4]);
  expect(a.sent[0].scene).toEqual({ name: room.name, key: room.key, width: 8, height: 9, x: -303, y: 171, variantKey: 'biome=vault' });
  const b3 = b.reply(3);
  expect(b.sent[4].seed).toBe(8);
  expect((await pending[7])?.bitmap).toBe(b3);
  const a2 = a.reply(2);
  expect((await pending[4])?.bitmap).toBe(a2);
  pool.dispose();
  expect((await Promise.all(pending)).filter(Boolean)).toHaveLength(2);
  expect(a.terminate).toHaveBeenCalledOnce();
  expect(b.terminate).toHaveBeenCalledOnce();
});

it('drops superseded requests and closes late replies even if the seed is identical', async () => {
  const { pool, slots: [a] } = setup(1);
  let current = true;
  const requests = Array.from({ length: 5 }, () => pool.paint(room, 123, settings, () => current));
  current = false;
  const stale = a.reply(0);
  expect(stale.close).toHaveBeenCalledOnce();
  expect(await requests[4]).toBeUndefined();
  const next = pool.paint(room, 123, settings, () => true);
  const active = a.reply(4);
  expect((await next)?.bitmap).toBe(active);
  pool.dispose();
  expect(a.reply(2).close).toHaveBeenCalledOnce();
  expect(await Promise.all(requests)).toEqual(Array(5).fill(undefined));
});

it('recovers all pending requests through the local painter when a worker fails or hangs', async () => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { pool, slots: [a] } = setup(1);
  const work = Array.from({ length: 8 }, () => pool.paint(room, 7, settings, () => true));
  vi.advanceTimersByTime(10000);
  expect(await Promise.all(work)).toEqual(Array(8).fill(undefined));
  expect(a.terminate).toHaveBeenCalledOnce();
  expect(warn).toHaveBeenCalledOnce();
  expect(await pool.paint(room, 8, settings, () => true)).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});
