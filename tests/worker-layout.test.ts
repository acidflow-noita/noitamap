import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { packWorkerLayout, unpackWorkerLayout } from '../src/telescope/worker-layout';
import { ParallelWorldWorkerPool } from '../src/telescope/pw-worker-pool';
import { layoutSnapshot, readSnapshotInputs } from '../src/telescope/snapshot-inputs';
import { serializeTileLayer, restoreTileLayer } from '../src/telescope/tile-layer-cache';

const source = readFileSync(resolve(import.meta.dirname, '../lib/noita-telescope-vm/js/tile_generator.js'), 'utf8');
const fill = new Function('CHUNK_SIZE', 'TILE_SIZE', [
  source.match(/function calculateMapDimensions\([\s\S]*?\n\}/)![0],
  source.match(/function generateFillLayer\([\s\S]*?\n\}/)![0],
  'return generateFillLayer;',
].join('\n'))(512, 10);

function sample() {
  const stone = { fillMaterial: 'rock_static' };
  return [
    fill('rock', stone, 4, 4),
    { path: [{ x: -0, y: -4 }, { x: 10.125, y: 2 }], buffer: new Uint8Array([1, 0, 255]),
      mineContacts: new Uint8Array([0, 1]), validChunks: new Set(['0,0', '1,1']) },
    fill('other', { fillMaterial: 'lava' }, 0, 0), fill('rock', stone, 69, 47),
    { path: null }, { path: [] },
  ];
}

it('round-trips the current full-pixel fill constructor, slot order and exact path numbers', () => {
  const original = sample();
  const packed = packWorkerLayout(original)!;
  expect(packed.layers).toHaveLength(3);
  expect(packed.layers[0].path).toBeInstanceOf(Float64Array);
  const received = structuredClone(packed, { transfer: [packed.fills.entries.buffer] });
  const layers = unpackWorkerLayout(received.layers, received.fills)!;
  expect(layers).toStrictEqual(original);
  expect(Object.keys(layers[0])).toEqual(Object.keys(original[0]));
  expect(layers[0].validChunks).not.toBe(layers[3].validChunks);
  expect(layers[0].poisByPW).not.toBe(layers[3].poisByPW);
  expect(original).toStrictEqual(sample());
});

it('retains the ordinary transfer when layer fields, valid chunks or paths differ', () => {
  const [fill, region] = sample();
  expect(packWorkerLayout([region])).toBeUndefined();
  expect(packWorkerLayout([fill, { path: new Float64Array() }])).toBeUndefined();
  expect(packWorkerLayout([{ ...fill, extra: 1 }])).toBeUndefined();
  expect(packWorkerLayout([{ ...fill, validChunks: new Set(['0,0']) }])).toBeUndefined();
  expect(packWorkerLayout([fill, { ...region, path: [{ x: 1, y: 2, extra: true }] }])).toBeUndefined();
  const packed = packWorkerLayout(sample())!;
  packed.fills.entries[10] = NaN;
  expect(unpackWorkerLayout(packed.layers, packed.fills)).toBeUndefined();
  packed.fills.entries[10] = 4;
  packed.fills.entries[0] = 65535;
  expect(unpackWorkerLayout(packed.layers, packed.fills)).toBeUndefined();
});

it('shares the compact layout with terrain while restoring the exact cache rows independently', async () => {
  const original = sample();
  const packed = packWorkerLayout(original)!;
  const layout = layoutSnapshot(17, packed.layers, packed.fills)!;
  const transfer = structuredClone(packed, { transfer: [packed.fills.entries.buffer] });
  const foreground = unpackWorkerLayout(transfer.layers, transfer.fills)!;
  const fills = structuredClone(transfer.fills, { transfer: [transfer.fills.entries.buffer] });
  const regions = foreground.filter(layer => !layer.isFill).map(serializeTileLayer).map(restoreTileLayer);
  const terrain = unpackWorkerLayout(regions, fills)!;
  const saved = await readSnapshotInputs({ layout, worlds: [], layers: original.length },
    { seed: 17, poisByPW: {}, pixelScenesByPW: {} });
  expect(saved.layers).toStrictEqual(original.map(serializeTileLayer));
  expect(terrain.map(serializeTileLayer)).toStrictEqual(saved.layers);
  expect(foreground).toStrictEqual(original);
});

it('requests compact layouts only for full Regular and decodes before resolving the worker lease', async () => {
  const worker: any = { postMessage: vi.fn(), terminate: vi.fn() };
  const pool = new ParallelWorldWorkerPool(() => worker);
  try {
    for (const [fullPixels, ngPlus, gameMode, prepareSnapshot] of [
      [true, 0, 'normal', true], [true, 0, 'normal', false], [true, 0, 'nightmare', true],
      [true, 1, 'normal', true], [false, 0, 'normal', true],
    ] as const) {
      const pending = pool.runLayout({ pw: 0, fullPixels, ngPlus, gameMode, prepareSnapshot });
      const [input] = worker.postMessage.mock.calls.at(-1);
      const compact = prepareSnapshot && fullPixels && ngPlus === 0 && gameMode === 'normal';
      expect(!!input.compactLayout).toBe(compact);
      const layers = sample();
      const packet = compact ? packWorkerLayout(layers) : undefined;
      worker.onmessage({ data: { success: true, requestId: input.requestId, pw: 0,
        layers: packet?.layers ?? layers, packedFills: packet?.fills, spawns: [] } });
      expect((await pending).layers).toStrictEqual(layers);
    }
  } finally { pool.dispose(); }
});
