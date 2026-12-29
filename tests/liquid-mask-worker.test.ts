import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { encodeLiquidMask, maskBlock } from '../src/liquids/mask-codec';
import { LIQUID_SURFACE } from '../src/liquids/mask-index';

let worker: { onmessage: (event: any) => Promise<void>; postMessage: ReturnType<typeof vi.fn> };
const bounds = { x: -3, y: 10, width: 3, height: 2 };
const bytes = encodeLiquidMask([maskBlock(-3, 10, 3, 2, new Uint8Array([0, 255, 0, 255, 255, 0]))!]);
beforeEach(async () => {
  vi.resetModules();
  worker = { onmessage: null!, postMessage: vi.fn() }; vi.stubGlobal('self', worker);
  await import('../src/liquids/mask-worker');
});
afterEach(() => vi.unstubAllGlobals());

describe('worker-owned sparse masks', () => {
  it.each([false, true])('decodes bounded assets once and reuses them without repeated fetches (gzip=%s)', async compressed => {
    const body = compressed ? gzipSync(bytes) : bytes;
    const fetcher = vi.fn(async () => new Response(Uint8Array.from(body).buffer)); vi.stubGlobal('fetch', fetcher);
    const sources = [{ url: '/mask', bytes: body.length, sha256: createHash('sha256').update(body).digest('hex') }];
    await worker.onmessage({ data: { id: 1, type: 'paint', bounds, sources } });
    expect([...worker.postMessage.mock.calls[0][0].pixels]).toEqual([0, 255, 0, 255, 255, 0]);
    await worker.onmessage({ data: { id: 2, type: 'paint', bounds, sources } });
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each(['html', 'size', 'hash', 'missing'])('rejects %s assets instead of painting an inferred mask', async failure => {
    vi.stubGlobal('fetch', vi.fn(async () => failure === 'missing'
      ? new Response('Not found', { status: 404 }) : new Response(failure === 'html' ? '<html>wrong route</html>' : Uint8Array.from(bytes).buffer)));
    const source = { url: '/mask', ...(failure === 'size' ? { bytes: 100000 } : {}),
      ...(failure === 'hash' ? { sha256: '0'.repeat(64) } : {}) };
    await worker.onmessage({ data: { id: 1, type: 'paint', bounds, sources: [source] } });
    expect(worker.postMessage.mock.calls[0][0]).toMatchObject({ id: 1, error: expect.any(String) });
    expect(worker.postMessage.mock.calls[0][0].pixels).toBeUndefined();
  });
  it('cancels an obsolete viewport while a shared asset loads, retaining that asset for the next view', async () => {
    let release!: (value: Response) => void;
    const fetcher = vi.fn(() => new Promise<Response>(resolve => { release = resolve; })); vi.stubGlobal('fetch', fetcher);
    const pending = worker.onmessage({ data: { id: 1, type: 'paint', bounds, sources: [{ url: '/mask' }] } });
    await worker.onmessage({ data: { id: 1, type: 'cancel' } });
    release(new Response(Uint8Array.from(bytes).buffer)); await pending;
    expect(worker.postMessage).not.toHaveBeenCalled();
    await worker.onmessage({ data: { id: 2, type: 'paint', bounds, sources: [{ url: '/mask' }] } });
    expect(fetcher).toHaveBeenCalledOnce(); expect(worker.postMessage.mock.calls[0][0].id).toBe(2);
  });
  it('uses the final grid across a block seam and distinguishes air from unknown cells', async () => {
    const air = 1, water = 57, stillWater = 10;
    const cells = new Uint16Array([air, 0, water, stillWater, water, water]);
    vi.doMock('../src/liquids/simulation/settle', () => ({ settle: async () => ({
      edits: new Uint32Array([(air << 22) | 2]), pages: new Uint16Array(),
    }) }));
    try {
      await worker.onmessage({ data: { id: 1, type: 'settle', bounds: { ...bounds, y: 255 }, cells } });
      expect([...worker.postMessage.mock.calls[0][0].surfaces]).toEqual([3, 5]);
    } finally { vi.doUnmock('../src/liquids/simulation/settle'); }
  });
  it('crops in the worker and returns no frame for an empty or fully excluded view', async () => {
    const pixels = new Uint8Array([0, 255, 0, 255, 255, 0]);
    await worker.onmessage({ data: { id: 1, type: 'crop', bounds, pixels: pixels.slice(), exclusions: [] } });
    expect(worker.postMessage.mock.calls[0][0].mask).toMatchObject({ x: -3, y: 10, width: 2, height: 2 });
    await worker.onmessage({ data: { id: 2, type: 'crop', bounds, pixels, exclusions: [bounds] } });
    expect(worker.postMessage.mock.calls[1][0].mask).toBeNull();
    const surface = new Uint8Array([0, 0, 0, LIQUID_SURFACE, LIQUID_SURFACE, LIQUID_SURFACE]);
    await worker.onmessage({ data: { id: 3, type: 'crop', bounds, pixels: surface,
      exclusions: [{ x: -2, y: 10, width: 1, height: 1 }] } });
    const cropped = worker.postMessage.mock.calls[2][0].mask;
    expect(cropped).toMatchObject({ x: -3, y: 11, width: 3, height: 1 });
    expect([...cropped.pixels]).toEqual([LIQUID_SURFACE, 255, LIQUID_SURFACE]);
  });
});
