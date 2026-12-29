import { packScenePages, type GenerationPage } from './generation-page';
import { packLayoutRuns, type LayerRuns } from './generation-layer-runs';
import { serializeTileLayer, type CachedTileLayer } from './tile-layer-cache';
import { unpackWorkerLayout, type WorkerFills } from './worker-layout';
import type { PixelScene, TileLayer } from './telescope-adapter';

// Windows Firefox can keep Generate busy after first paint while the large
// layout packet reaches storage. In Chromium the writer usually finishes
// before paint already, and earlier compression competes with that frame.
export const overlapSnapshot = /Windows.*Firefox\//.test(globalThis.navigator?.userAgent ?? '');

/** One sealed message per producer. Only the receiving ends cross the page
 * thread. A different generation, even of the same seed, has its own ports. */
export type SnapshotInputs = { layout: MessagePort; worlds: MessagePort[]; layers: number };
type Layout = { seed: number; layers: CachedTileLayer[]; fills?: WorkerFills; runs?: LayerRuns };
type World = { seed: number; world: string; count: number; scenes: number;
  pages: GenerationPage[]; art: GenerationPage[] };

function queue(value: Layout | World, transfer: ArrayBuffer[]) {
  const { port1, port2 } = new MessageChannel();
  // Let the empty port reach the storage worker first. Firefox otherwise
  // relays a multi-megabyte queued packet through the window twice.
  const timeout = setTimeout(close, 5000);
  function close() {
    clearTimeout(timeout);
    port1.onmessage = null;
    port1.close();
  }
  port1.onmessage = event => {
    if (event.data === 'discard') return close();
    if (event.data !== 'read') return;
    port1.onmessage = close;
    try { port1.postMessage(value, transfer); } catch { close(); }
  };
  return port2;
}

export function layoutSnapshot(seed: number, source: TileLayer[], fills?: WorkerFills,
  afterScan?: (prepare: () => void) => void) {
  try {
    const layers = source.map(serializeTileLayer);
    const transfer = layers.flatMap(layer => layer.buffer ? [layer.buffer] : []);
    if (fills) {
      const entries = fills.entries.slice();
      transfer.push(entries.buffer);
      fills = { ...fills, entries };
    }
    const packet: Layout = { seed, layers, fills };
    if (fills && afterScan) {
      const packed = fills;
      afterScan(() => {
        try {
          // The cache hashes layer lengths in world order, including the
          // empty fill slots. Keep the smaller fill table for transport.
          const ordered = unpackWorkerLayout(layers, packed);
          const runs = ordered && packLayoutRuns(ordered);
          if (!runs) return;
          const metadata = layers.map(layer => ({ ...layer, buffer: null }));
          const buffers = [packed.entries.buffer, runs.lengths.buffer, ...runs.chunks.map(c => c.buffer)];
          transfer.splice(0, transfer.length, ...buffers as ArrayBuffer[]);
          packet.layers = metadata;
          packet.runs = runs;
        } catch { /* Retain the ordinary uncompressed packet on failure. */ }
      });
    }
    return queue(packet, transfer);
  } catch { return; } // Storage is optional, including in restricted workers.
}

export function worldSnapshot(seed: number, pw: number, count: number, pages: GenerationPage[], scenes: PixelScene[]) {
  try {
    const world = pw + ',0';
    const art = packScenePages({ [world]: scenes })?.get(world);
    if (!art) return;
    const transfer = art.map(page => page.data.buffer as ArrayBuffer);
    // The public inventory owns the originals. Keep the independent copies
    // in this worker until storage requests them or the port expires.
    const copy = (field: Float64Array) => {
      const data = field.slice();
      transfer.push(data.buffer);
      return data;
    };
    const stored = pages.map(p => Array.isArray(p) ? p : {
      ...p, data: copy(p.data), ...(p.children && { children: copy(p.children) }),
    });
    return queue({ seed, world, count, pages: stored, scenes: scenes.length, art }, transfer);
  } catch { return; }
}

function receive<T>(port: MessagePort) {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(fail, 500);
    function fail() {
      clearTimeout(timeout);
      reject(new Error('Missing generation snapshot input'));
    }
    port.onmessageerror = fail;
    port.onmessage = event => {
      clearTimeout(timeout);
      try { port.postMessage(true); } catch { /* The sender can also retire on its own. */ }
      resolve(event.data);
    };
    try { port.postMessage('read'); } catch { fail(); }
  }).finally(() => port.close());
}

export async function readSnapshotInputs(inputs: SnapshotInputs, entry: {
  seed: number; poisByPW: Record<string, unknown[]>; pixelScenesByPW: Record<string, unknown[]>;
}) {
  const [layout, worlds] = await Promise.all([
    receive<Layout>(inputs.layout), Promise.all(inputs.worlds.map(port => receive<World>(port))),
  ]);
  const keys = Object.keys(entry.poisByPW);
  const layers = layout.fills
    ? unpackWorkerLayout(layout.layers, layout.fills)?.map(layer => layer.isFill ? serializeTileLayer(layer) : layer)
    : layout.layers;
  if (layout.seed !== entry.seed || layers?.length !== inputs.layers || !inputs.layers ||
      worlds.length !== keys.length || keys.length !== Object.keys(entry.pixelScenesByPW).length)
    throw new Error('Mismatched generation snapshot');
  const pages = new Map<string, GenerationPage[]>(), scenes = new Map<string, GenerationPage[]>();
  for (let i = 0; i < keys.length; ++i) {
    const world = keys[i], source = worlds[i];
    if (source.seed !== entry.seed || source.world !== world || source.count !== entry.poisByPW[world].length ||
        source.scenes !== entry.pixelScenesByPW[world]?.length) throw new Error('Mismatched world snapshot');
    pages.set(world, source.pages);
    scenes.set(world, source.art);
  }
  return { layers, pages, scenes, runs: layout.runs };
}
