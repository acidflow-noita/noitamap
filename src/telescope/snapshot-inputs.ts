import { packScenePages, type GenerationPage } from './generation-page';
import { serializeTileLayer, type CachedTileLayer } from './tile-layer-cache';
import { unpackWorkerLayout, type WorkerFills } from './worker-layout';
import type { PixelScene, TileLayer } from './telescope-adapter';

/** One sealed message per producer. Only the receiving ends cross the page
 * thread. A different generation, even of the same seed, has its own ports. */
export type SnapshotInputs = { layout: MessagePort; worlds: MessagePort[]; layers: number };
type Layout = { seed: number; layers: CachedTileLayer[]; fills?: WorkerFills };
type World = { seed: number; world: string; count: number; scenes: number;
  pages: GenerationPage[]; art: GenerationPage[] };

function queue(value: Layout | World, transfer: ArrayBuffer[]) {
  const { port1, port2 } = new MessageChannel();
  // The reader moves twice before it starts. Closing its peer immediately
  // can discard the queued transfer in Firefox. Acknowledge receipt and
  // bound the sender's lifetime even when the generation is superseded.
  const timeout = setTimeout(() => port1.close(), 5000);
  const close = () => { clearTimeout(timeout); port1.close(); };
  port1.onmessage = close;
  try {
    port1.postMessage(value, transfer);
    return port2;
  } catch {
    close();
    port2.close();
    return undefined;
  }
}

export function layoutSnapshot(seed: number, source: TileLayer[], fills?: WorkerFills) {
  try {
    const layers = source.map(serializeTileLayer);
    // The typed fill table is cloned once. Its original buffer still has
    // to reach the page and terrain worker.
    return queue({ seed, layers, fills }, layers.flatMap(layer => layer.buffer ? [layer.buffer] : []));
  } catch { return; } // Storage is optional, including in restricted workers.
}

export function worldSnapshot(seed: number, pw: number, count: number, pages: GenerationPage[], scenes: PixelScene[]) {
  try {
    const world = pw + ',0';
    const art = packScenePages({ [world]: scenes })?.get(world);
    if (!art) return;
    // Keep the original POI buffers for the foreground transfer. Only
    // the scene projection belongs exclusively to the cache.
    return queue({ seed, world, count, pages, scenes: scenes.length, art },
      art.map(page => page.data.buffer as ArrayBuffer));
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
  return { layers, pages, scenes };
}
