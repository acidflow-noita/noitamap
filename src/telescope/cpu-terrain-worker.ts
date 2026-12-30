import { receiveWorldKernel, prepareWorldKernel } from './world-kernel';
import { restoreTileLayer } from "./tile-layer-cache";

let terrain: Awaited<
  ReturnType<typeof import("./cpu-terrain-core").createCpuTerrain>
> | null = null;
let surface: Awaited<ReturnType<typeof import('./ng-plus-surface-raster').createNGPlusSurfaceRaster>> | null = null;
let edges: Awaited<ReturnType<typeof import('./worker-edge-raster').createWorkerEdgeRaster>> | null = null;
async function openEdges(generation: any) {
  const { seed, worldSize, pixels, covered, layers } = generation;
  if (covered) void prepareWorldKernel();
  const { createWorkerEdgeRaster } = await import('./worker-edge-raster');
  return createWorkerEdgeRaster(seed, worldSize, pixels,
    covered ? { covered } : { layers: layers.map(restoreTileLayer) });
}
const cancelled = new Set<number>();
const active = new Set<number>();
let edgeQueue = Promise.resolve();
// Keep the queue with its initialized edge inputs if a WebKit lazy
// import evaluates this worker entry a second time.
self.onmessage ??= ({ data }) => {
  if (receiveWorldKernel(data)) return;
  const { id, type } = data;
  if (type === 'prepare-edges') {
    void prepareWorldKernel();
    void import('./worker-edge-raster').then(api => api.prepareEdgeAtlas()).catch(() => {});
    return;
  }
  if (type === 'reset') {
    terrain = null; surface = null; edges = null;
    return;
  }
  if (type === "cancel") {
    if (active.has(id)) cancelled.add(id);
    return;
  }
  if (data.queueEdge) {
    // The sampler owns a single lattice window and scratch buffer. Serialize
    // patches even when the current one yields for cancellation.
    active.add(id);
    edgeQueue = edgeQueue.then(() => run(data));
  } else void run(data);
};

async function run(data: any) {
  const { id, type } = data;
  try {
    if (cancelled.has(id)) { self.postMessage({ id, type: 'cancelled' }); return; }
    if (type === "init") {
      // A pool slot keeps one plane resident. Release the previous material
      // lattice before loading a different one; never multiply it by all planes.
      terrain = null;
      surface = null;
      edges = null;
      if (data.generation.kind === 'world-edges') {
        edges = await openEdges(data.generation);
        self.postMessage({ id, type: 'ready' });
        return;
      }
      if (data.generation.kind === 'ng-plus-surface') {
        const [{ createNGPlusSurfaceRaster }, { loadNGPlusSurfaceLandmarkMasks }] = await Promise.all([
          import('./ng-plus-surface-raster'), import('./ng-plus-surface-landmarks'),
        ]);
        const { seed, pixels, cells, sky } = data.generation;
        // When a replacement hillside is lower, its generated air erases old
        // ground. Supply that air with the same panorama as the capture.
        let paint;
        if (sky) {
          const [{ painterFromArchive }, { startingSky }, response] = await Promise.all([
            import('../sky/art'), import('../sky/start-state'), fetch(new URL('../sky/sky-art.bin', import.meta.url)),
          ]);
          if (response.ok) paint = await painterFromArchive(response, startingSky(seed, sky.ngPlus, new Date(sky.startedAt),
            true, undefined, new Date(sky.weatherAt ?? sky.startedAt)), [], 'ng-plus');
        }
        surface = await createNGPlusSurfaceRaster(seed, pixels, cells, await loadNGPlusSurfaceLandmarkMasks(), paint);
        self.postMessage({ id, type: 'ready' });
        return;
      }
      void prepareWorldKernel();
      const { createCpuTerrain } = await import("./cpu-terrain-core");
      terrain = await createCpuTerrain({
        ...data.generation,
        tileLayers: data.generation.tileLayers.map(restoreTileLayer),
      });
      self.postMessage({
        id,
        type: "ready",
        mapWidth: terrain.mapWidth,
        centerPx: terrain.centerPx,
        stats: terrain.stats,
      });
    } else if (type === "render" || type === "present") {
      if (type === 'render' && data.generation?.inlineEdges) {
        terrain = null; surface = null; edges = null;
        active.add(id);
        edges = await openEdges(data.generation);
        if (cancelled.has(id)) { self.postMessage({ id, type: 'cancelled' }); return; }
      }
      if (!edges && !terrain && !surface) throw new Error("CPU terrain resources are not ready");
      const { x, y, width, height, step = 1 } = data;
      if (
        ![x, y, width, height].every(Number.isSafeInteger) ||
        width < 1 ||
        width > 512 ||
        height < 1 ||
        height > 512 ||
        !Number.isSafeInteger(step) || step < 1 || (step & (step - 1)) !== 0
      ) {
        throw new Error("Invalid CPU terrain tile dimensions");
      }
      active.add(id);
      if (edges) {
        if (data.border instanceof Uint32Array) {
          const materials = edges.sampleBorder(x, y, data.window, data.border);
          self.postMessage({ id, type: 'tile', materials }, [materials.buffer]);
          return;
        }
        const image = await edges(x, y, width, height, data.window, data.scenes, () => !cancelled.has(id));
        if (cancelled.has(id)) self.postMessage({ id, type: 'cancelled' });
        else self.postMessage({ id, type: 'tile', width, height, pixels: image.buffer }, [image.buffer]);
        return;
      }
      const pixels =
        type === "present"
          ? new Uint8ClampedArray(data.pixels)
          : new Uint8ClampedArray(width * height * 4);
      if (pixels.length !== width * height * 4)
        throw new Error("Invalid terrain presentation buffer");
      const hasContent = !!surface || terrain!.contains(x, y, width, height);
      let yieldAt = performance.now() + 12;
      for (
        let row = 0;
        type === "render" && hasContent && row < height;
        row += 16
      ) {
        if (cancelled.has(id)) break;
        const end = Math.min(row + 16, height);
        if (surface) {
          pixels.set(surface(x, y + row * step, width, end - row, step), row * width * 4);
        } else {
          terrain!.renderRows(x, y, width, row, end, pixels);
        }
        if (row + 16 < height && performance.now() >= yieldAt) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          yieldAt = performance.now() + 12;
        }
      }
      if (cancelled.has(id)) self.postMessage({ id, type: "cancelled" });
      else {
        if (hasContent && terrain) terrain.finish(pixels, x, y, width, height);
        self.postMessage(
          { id, type: "tile", width, height, pixels: pixels.buffer },
          [pixels.buffer],
        );
      }
    } else throw new Error(`Unknown CPU terrain request: ${type}`);
  } catch (error) {
    self.postMessage({
      id,
      type: "error",
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  } finally {
    active.delete(id);
    cancelled.delete(id);
  }
}
