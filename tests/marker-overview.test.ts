import { DOMMatrix } from '@napi-rs/canvas';
import { afterEach, expect, it, vi } from 'vitest';
import { createMarkerArt, startOverview } from '../src/telescope/marker-art';
import { overviewPlan } from '../src/telescope/marker-overview';
import type { MarkerTable } from '../src/telescope/marker-records';

afterEach(() => vi.unstubAllGlobals());

function harness(loading = false) {
  const workers: { terminate: () => void; postMessage: () => void; onmessage: (event: any) => void }[] = [];
  vi.stubGlobal('Worker', class {
    terminate = vi.fn();
    postMessage = vi.fn();
    onmessage = vi.fn();
    constructor() { workers.push(this); }
  });
  vi.stubGlobal('createImageBitmap', async () => ({ close() {} }));
  vi.stubGlobal('OpenSeadragon', { pixelDensityRatio: 2 });
  vi.stubGlobal('DOMMatrix', DOMMatrix);
  let matrix = new DOMMatrix();
  const context = {
    canvas: { width: 1280, height: 840 }, globalAlpha: 1,
    getTransform: () => matrix, transform: (...v: number[]) => { matrix = new DOMMatrix(v); },
    save() {}, restore() {}, resetTransform() {}, drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D;
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return context; } });
  const sheet = {} as HTMLImageElement, controller = new AbortController();
  const viewport = {
    getRotation: () => 0, getFlip: () => false, getContainerSize: () => ({ x: 640 }),
    getBoundsNoRotate: () => ({ x: -62000, y: -41000, width: 120000 }),
    getCenter: () => ({ x: -2000, y: 1000 }), getMargins: () => ({ left: 10, top: 2, right: 30 }),
  };
  const viewer = { viewport, drawer: { context, getType: () => 'canvas' } };
  const waiting = startOverview(viewer, loading ? Promise.resolve(sheet) : sheet, controller.signal)!;
  const bounds = { originX: -55000, originY: -38000, bboxWidth: 109000, bboxHeight: 75000, data: new ArrayBuffer(1) };
  const plan = overviewPlan(waiting.hint.camera, bounds)!;
  const table = { rotated: new Uint8Array([1, 0]) } as MarkerTable;
  const overview = { rotated: table.rotated.slice(), plan, commands: new Float64Array(14), offsets: new Uint32Array([0, 7, 14]) };
  const use = vi.fn(), build = vi.fn(async () => new Float64Array(14));
  const create = () => createMarkerArt(bounds.bboxWidth, bounds.bboxHeight, sheet, build, vi.fn(), true, { table, use });
  const first = { close: vi.fn() };
  const reply = () => workers[0].onmessage({ data: { image: first } });
  const pan = () => { matrix.e += 1e-10; };
  return { waiting, workers, context, controller, table, overview, use, build, create, first, reply, pan };
}

it.each(['before', 'after'])('uses a matching worker image that arrives %s the validated projection', async timing => {
  const h = harness(timing === 'after');
  await vi.waitFor(() => expect(h.workers[0].postMessage).toHaveBeenCalledOnce());
  const m = h.context.getTransform();
  expect(m.e).toBe(90);
  expect(m.f).toBe(34);
  if (timing === 'before') h.reply();
  h.waiting.attach(h.table, h.overview);
  const art = h.create(), ready = art.prime(h.context, m);
  if (timing === 'after') h.reply();
  await ready;
  expect(h.build).not.toHaveBeenCalled();
  expect(h.use).toHaveBeenCalledExactlyOnceWith(h.overview);
  expect(h.workers).toHaveLength(1);
  expect(art.draw(h.context, () => false)).toBe(true);
  expect(h.context.drawImage).toHaveBeenCalledWith(h.first, 0, 0);
  h.controller.abort();
  expect(h.first.close).not.toHaveBeenCalled();
  art.dispose();
  expect(h.first.close).toHaveBeenCalledOnce();
});

it.each(['camera', 'rotation', 'cancel'])('discards obsolete overview pixels on %s and keeps native commands', async change => {
  const h = harness();
  await vi.waitFor(() => expect(h.workers[0].postMessage).toHaveBeenCalledOnce());
  h.reply();
  if (change === 'rotation') h.overview.rotated[0] = 0;
  h.waiting.attach(h.table, h.overview);
  if (change === 'camera') h.pan();
  if (change === 'cancel') h.controller.abort();
  const art = h.create(), ready = art.prime(h.context, h.context.getTransform());
  await vi.waitFor(() => expect(h.workers).toHaveLength(2));
  expect(h.first.close).toHaveBeenCalledOnce();
  expect(h.workers[0].terminate).toHaveBeenCalledOnce();
  expect(h.use).not.toHaveBeenCalled();
  expect(h.build).toHaveBeenCalledOnce();
  h.workers[1].onmessage({ data: { image: { close() {} } } });
  await ready;
  art.dispose();
});
