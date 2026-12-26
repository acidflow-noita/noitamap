import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRoomArt } from '../src/telescope/room-art';

const mock = vi.hoisted(() => ({ render: vi.fn(), paint: vi.fn(), pool: vi.fn(), parallel: vi.fn() }));
vi.mock('../src/telescope/terrain-material-atlas', () => ({ getMaterialAtlas: () => ({}) }));
vi.mock('../src/telescope/scene-material-grid', () => ({ sceneMaterialAt: () => () => 1 }));
vi.mock('../src/telescope/scene-inputs', () => ({
  ensurePixelSceneData: async () => ({ width: 8, height: 8, imgElement: new Uint8Array(256) }),
}));
vi.mock('../src/telescope/terrain-scenes', () => ({ loadSceneMaterialPainter: async () => mock.render }));
vi.mock('../src/telescope/terrain-material-colors', () => ({ terrainMaterialColors: () => () => 0xff302010 }));
vi.mock('../src/telescope/scene-options', () => ({ pixelSceneConfig: {} }));
vi.mock('../src/telescope/parallel-pipeline', () => ({ useParallelPipeline: mock.parallel }));
vi.mock('../src/telescope/scene-art-client', () => ({ sceneArtists: mock.pool }));

const scene = (x: number) => ({ key: 'test/room', name: 'test', x, y: 0, width: 8, height: 8 });
const view = (scale: number) => ({
  canvas: { width: 100, height: 100 },
  getTransform: () => ({ a: scale, d: scale, b: 0, c: 0, e: 0, f: 0 }),
  drawImage: vi.fn(),
}) as unknown as CanvasRenderingContext2D;

let idle: (() => void) | undefined;
beforeEach(() => {
  vi.resetAllMocks();
  mock.render.mockImplementation(() => ({ pixels: new Uint8Array(256) }));
  mock.pool.mockReturnValue({ paint: mock.paint });
  mock.parallel.mockReturnValue(true);
  idle = undefined;
  vi.stubGlobal('document', { hidden: false });
  vi.stubGlobal('requestIdleCallback', (fn: () => void) => { idle = fn; return 4; });
  vi.stubGlobal('cancelIdleCallback', vi.fn());
  vi.stubGlobal('OffscreenCanvas', class {
    constructor(public width: number, public height: number) {}
    getContext() {
      return { canvas: this, createImageData: () => ({ data: new Uint8ClampedArray(256) }), putImageData() {} };
    }
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

async function runIdle() {
  const callback = idle;
  idle = undefined;
  expect(callback).toBeTypeOf('function');
  callback?.();
  await new Promise(resolve => setTimeout(resolve, 0));
}

it('keeps a recently visited native room when panning across the cache limit', async () => {
  const art = await createRoomArt(123, () => true);
  const rooms = await Promise.all(Array.from({ length: 17 }, (_, i) => art.bind(scene(i))));
  const ctx = view(1);
  for (const draw of rooms.slice(0, 16)) draw(ctx, 0, 0);
  rooms[0](ctx, 0, 0);
  rooms[16](ctx, 0, 0);
  rooms[0](ctx, 0, 0);
  expect(mock.render).toHaveBeenCalledTimes(17);
  rooms[1](ctx, 0, 0);
  expect(mock.render).toHaveBeenCalledTimes(18);
  expect(idle).toBeUndefined();
  art.close();
});

it('releases cancelled and failed paint reservations and closes the retained image on teardown', async () => {
  const art = await createRoomArt(123, () => true);
  const bitmap = { close: vi.fn() };
  mock.paint.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('cancelled')).mockResolvedValueOnce({ bitmap });
  // Charge more than half the worker budget so any leaked reservation
  // would block the very next job. The synthetic input still has 8×8 pixels.
  const draw = await art.bind({ ...scene(1), width: 3000, height: 3000 });
  const ctx = view(.1);
  for (let i = 0; i < 3; i++) {
    draw(ctx, 0, 0);
    await runIdle();
  }
  expect(mock.pool).toHaveBeenCalledWith(false);
  expect(mock.paint).toHaveBeenCalledTimes(3);
  draw(ctx, 0, 0);
  expect(ctx.drawImage).toHaveBeenLastCalledWith(bitmap, 0, 0);
  art.close();
  expect(bitmap.close).toHaveBeenCalledOnce();
});

it('uses only one existing idle painter on smaller configurations and releases any late result', async () => {
  mock.parallel.mockReturnValue(false);
  const bitmap = { close: vi.fn() };
  let finish!: () => void;
  mock.paint.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ bitmap }); }));
  const art = await createRoomArt(123, () => true);
  const ctx = view(.1);
  for (let i = 0; i < 3; i++) (await art.bind(scene(i)))(ctx, 0, 0);
  expect(mock.paint).not.toHaveBeenCalled();
  await runIdle();
  expect(mock.pool).toHaveBeenCalledWith(false);
  expect(mock.paint).toHaveBeenCalledOnce();
  art.close();
  finish();
  await Promise.resolve();
  expect(bitmap.close).toHaveBeenCalledOnce();
  expect(mock.paint).toHaveBeenCalledOnce();
});
