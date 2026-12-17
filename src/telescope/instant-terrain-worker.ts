import { prepareWorldKernel } from './world-kernel';
import { caveWalker } from './cave-walker';
import { sineTable } from './terrain-cave-cache';
import { primePyramidWorkers } from './pyramid-workers';
import { loadOnce } from './load-once';
import { unpackClipInputs } from './clipping-transfer';
import { readTerrainUpload, type IndexedMaterialGrid } from "./terrain-upload-cache";
import { installTelescopeShim } from "./telescope-dom-shim";
import { installFetchInterceptor } from "./telescope-data-bridge";
import { restoreTileLayer } from "./tile-layer-cache";
import { unpackWorkerLayout } from './worker-layout';
import { waitForTerrainGPU } from './terrain-gpu-ready';
import { createTerrainViewportCompositor, renderWorkerViewport } from './terrain-viewport-compositor';
import type { createGPUViewportCompositor } from './gpu-viewport-compositor';

if (typeof window === "undefined") (globalThis as any).window = self;
if (typeof document === "undefined")
  (globalThis as any).document = {
    createElement: (tag: string) =>
      tag === "canvas"
        ? new OffscreenCanvas(1, 1)
        : {
            style: {},
            appendChild() {},
            setAttribute() {},
            remove() {},
          },
    getElementById: () => null,
    body: { appendChild() {} },
  };
installTelescopeShim();
installFetchInterceptor(true);

let renderer: any;
let resources: any;
let config: any;
let warm: Promise<void> | undefined;
let resourcesLoaded: Promise<void> | undefined;
let presentation: ReturnType<typeof createTerrainViewportCompositor> | Awaited<ReturnType<typeof createGPUViewportCompositor>> | undefined;
let activeToken = 0;
let latestToken = 0;
let queue: Promise<void> = Promise.resolve();
const cancelled = new Set<number>();
const outstanding = new Set<number>();

function prewarm() {
  return (warm ??= (async () => {
    const { prewarmTerrainShader, createTerrainWebGL2Context } =
      await import("./terrain-shader-prewarm");
    const canvas = new OffscreenCanvas(1, 1);
    const gl = createTerrainWebGL2Context(canvas);
    if (!gl) throw new Error("OffscreenCanvas WebGL2 unavailable");
    renderer = { canvas, gl, initContext: () => true };
    canvas.addEventListener("webglcontextlost", (event) => {
      event.preventDefault();
      renderer.contextLost = true;
      renderer.textures = null;
      renderer.program = null;
    });
    canvas.addEventListener("webglcontextrestored", () => {
      renderer.contextLost = false;
      renderer.sourceKey = null;
    });
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    await prewarmTerrainShader(renderer);
  })());
}

function loadResources() {
  return (resourcesLoaded ??= (async () => {
    // init arrives only after the main archive and generated layers are ready.
    // Shader-only prewarm must not evaluate the generator's archive-dependent
    // top-level imports while a cold data.zip download is still in flight.
    const [
      { GLTerrainRenderer },
      { initMaterialAtlas },
      { GENERATOR_CONFIG },
      { SharedInstantTerrainResources },
    ] = await Promise.all([
      import("noita-telescope-full-pixels/gl/terrain_renderer.js"),
      import("noita-telescope-full-pixels/gl/material_atlas.js"),
      import("noita-telescope-full-pixels/generator_config.js"),
      import("./shared-instant-terrain"),
    ]);
    await Promise.all([prewarm(), initMaterialAtlas()]);
    config = GENERATOR_CONFIG;
    const warmed = renderer;
    renderer = Object.assign(new GLTerrainRenderer(), {
      canvas: warmed.canvas,
      gl: warmed.gl,
      program: warmed.program,
      uniforms: warmed.uniforms,
      shaderWarmupMs: warmed.shaderWarmupMs,
      contextLost: warmed.contextLost ?? false,
    });
    resources = new SharedInstantTerrainResources(renderer);
  })());
}

function sendUpload(id: number, upload: unknown) {
  const buffers = new Set<ArrayBuffer>(), seen = new Set<object>();
  const visit = (value: any) => {
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (ArrayBuffer.isView(value)) buffers.add(value.buffer as ArrayBuffer);
    else if (value instanceof ArrayBuffer) buffers.add(value);
    else if (value instanceof Map) for (const item of value.values()) visit(item);
    else for (const item of Object.values(value)) visit(item);
  };
  visit(upload);
  self.postMessage({ id, upload }, [...buffers]);
}

const uploadModules = loadOnce(() => Promise.all([
  import('./shared-instant-terrain'), import('noita-telescope-full-pixels/generator_config.js'),
  import('noita-telescope-full-pixels/gl/engine_resources.js'),
]));
const viewportModule = loadOnce(() => import('./gpu-viewport-compositor'));
let grids: { seed: number; texture: import('./terrain-cave-cache').SeedTexture } | undefined;

self.onmessage = ({ data }) => {
  const { id, type, token } = data;
  if (type === 'modules') {
    // Never make another seed, a restore or cancellation wait in the queue.
    void Promise.allSettled([uploadModules(), viewportModule(), prepareWorldKernel()]);
    self.postMessage({ id });
    return;
  }
  if (type === "cancel") {
    if (outstanding.has(id)) cancelled.add(id);
    return;
  }
  if (type === "init" || type === "prepare" || type === "restore-upload") latestToken = token;
  // Restore-only jobs consume the saved lattice and need no generator.
  if (type === 'prepare' || type === 'init' || type === 'seed-grids') void prepareWorldKernel();
  outstanding.add(id);
  queue = queue
    .then(async () => {
      // Yield between tiles so cancel/reseed messages can reach this queue.
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (cancelled.has(id)) throw new Error("Terrain request cancelled");
      if (type === 'seed-grids') {
        // A previous seed may still own the helper pool until this job
        // reaches the head of the queue. Reuse those workers first.
        if (data.helpers) primePyramidWorkers(data.helpers);
        const [, , { buildSinHashAndGrids }] = await uploadModules();
        grids = { seed: data.seed, texture: buildSinHashAndGrids(data.seed, caveWalker(), sineTable()) };
        self.postMessage({ id });
      } else if (type === "prewarm") {
        await prewarm();
        self.postMessage({ id, shaderWarmupMs: renderer.shaderWarmupMs });
      } else if (type === "restore-upload") {
        const seed = data.seed ?? 0;
        const upload = await readTerrainUpload(data.world, data.limit, seed, true);
        if (token !== latestToken) throw new DOMException("Obsolete terrain restore", "AbortError");
        if (upload) {
          const sinHash = upload.sinHash ??
            (await import('noita-telescope-full-pixels/gl/engine_resources.js')).buildSinHashAndGrids(seed);
          if (token !== latestToken) throw new DOMException('Obsolete terrain restore', 'AbortError');
          activeToken = token;
          sendUpload(id, { ...upload, sinHash });
        }
        else self.postMessage({ id });
      } else if (type === 'prepare') {
        if (token !== latestToken) throw new DOMException('Obsolete terrain preparation', 'AbortError');
        const [{ buildSharedTerrainUpload }, { GENERATOR_CONFIG }, { buildSinHashAndGrids }] = await uploadModules();
        const gen = data.generation;
        const seed = gen.seed ?? 0;
        const sinHash = grids && grids.seed === seed ? grids.texture : buildSinHashAndGrids(seed);
        grids = undefined;
        let gridSent = false;
        const publishGrid = gen.streamGrid ? (lattice: IndexedMaterialGrid) => {
          if (token !== latestToken || cancelled.has(id)) return;
          // chunkCovered remains live in this worker for the compact cache.
          const { data, indices } = lattice.pairs;
          self.postMessage({ id, token, progress: true, lattice }, [data.buffer, indices.buffer]);
          gridSent = true;
        } : undefined;
        const regions = gen.tileLayers.map(restoreTileLayer);
        const layers = gen.packedFills ? unpackWorkerLayout(regions, gen.packedFills) : regions;
        if (!layers) throw new Error('Invalid compact terrain layout');
        const upload = await buildSharedTerrainUpload(layers, gen.biomeData, {
          seed: gen.seed, worldCacheKey: gen.worldCacheKey, isNGP: gen.isNGP, gameMode: gen.gameMode,
          // A direct upload request arrives only after the lookup missed,
          // or when a new generation has a new, unique sky start time.
          terrainLookup: 'miss', indexed: true, cave: { seed, texture: sinHash }, liquidMaterialIds: gen.liquidMaterialIds,
          parallelPlants: gen.parallelPlants, publishGrid,
          lut: { recolorMaterials: true, clearSpawnPixels: true }, generatorConfig: GENERATOR_CONFIG,
        }, data.limit);
        if (token !== latestToken) throw new DOMException('Obsolete terrain preparation', 'AbortError');
        activeToken = token;
        // The matching request rejoins the early texture to the final upload.
        const engine = gridSent ? { ...upload.engine, lattice: undefined } : upload.engine;
        sendUpload(id, { ...upload, engine, sinHash });
      } else if (type === 'clip-data') {
        if (token !== activeToken || token !== latestToken) throw new DOMException('Obsolete clipping data', 'AbortError');
        const { packViewportClipping } = await viewportModule();
        const packed = await packViewportClipping(unpackClipInputs(data.inputs), data.bounds, new AbortController().signal);
        if (token !== latestToken) throw new DOMException('Obsolete clipping data', 'AbortError');
        self.postMessage({ id, packed }, [packed.data.buffer]);
      } else if (type === "init") {
        await loadResources();
        if (token !== latestToken)
          throw new DOMException("Obsolete terrain generation", "AbortError");
        const started = performance.now();
        const gen = data.generation;
        const ready = await resources.ensureResources(
          gen.tileLayers.map(restoreTileLayer),
          gen.biomeData,
          {
            isNGP: gen.isNGP,
            gameMode: gen.gameMode ?? "normal",
            seed: gen.seed,
            worldCacheKey: gen.worldCacheKey,
            lut: { recolorMaterials: true, clearSpawnPixels: true },
            engineTerrain: true,
            generatorConfig: config,
          },
        );
        if (token !== latestToken)
          throw new DOMException("Obsolete terrain generation", "AbortError");
        if (!ready || !renderer.engineReady || renderer.gl.getError())
          throw new Error(
            renderer.failed || "Worker WebGL2 terrain resources unavailable",
          );
        activeToken = token;
        presentation?.dispose();
        presentation = undefined;
        self.postMessage({
          id,
          resourceMs: performance.now() - started,
          shaderWarmupMs: renderer.shaderWarmupMs,
        });
      } else if (type === "material-grid") {
        if (token !== activeToken || token !== latestToken) throw new DOMException("Obsolete material grid", "AbortError");
        const lattice = resources.materialLattice;
        resources.materialLattice = undefined;
        // All plane textures have been uploaded. The CPU scene sampler now owns these arrays.
        self.postMessage({ id, lattice }, lattice ? [lattice.cov.buffer, lattice.mat.buffer, lattice.chunkCovered.buffer] : []);
      } else if (type === 'liquid-materials') {
        if (token !== activeToken || token !== latestToken)
          throw new DOMException('Obsolete liquid mask', 'AbortError');
        const { queryLiquidMaterials } = await import('./liquid-material-query');
        const tiles = await queryLiquidMaterials(renderer, resources, data.rects, data.plane);
        if (token !== latestToken) throw new DOMException('Obsolete liquid mask', 'AbortError');
        self.postMessage({ id, tiles }, (tiles ?? []).map(tile => tile.buffer as ArrayBuffer));
      } else if (type === 'presentation') {
        if (token !== activeToken || token !== latestToken)
          throw new DOMException('Obsolete terrain generation', 'AbortError');
        presentation?.dispose();
        // Clip the finished terrain with the same shader as the main renderer.
        // Moving each WebGL strip through two resizable 2D surfaces can block
        // a healthy software adapter for longer than the frame watchdog.
        try {
          const { createGPUViewportCompositor } = await viewportModule();
          presentation = await createGPUViewportCompositor(renderer, data.inputs, data.bounds, new AbortController().signal);
        } catch {
          presentation = createTerrainViewportCompositor(data.inputs);
        }
        if (token !== latestToken) {
          presentation.dispose(); presentation = undefined;
          throw new DOMException('Obsolete terrain generation', 'AbortError');
        }
        self.postMessage({ id });
      } else if (type === 'frame') {
        if (token !== activeToken || token !== latestToken)
          throw new DOMException('Obsolete terrain generation', 'AbortError');
        if (!presentation) throw new Error('Viewport masks are not ready');
        const started = performance.now();
        const compositor = presentation;
        const yieldWorker = async () => {
          await new Promise(resolve => setTimeout(resolve, 4));
          if (cancelled.has(id) || token !== latestToken) throw new DOMException('Obsolete terrain frame', 'AbortError');
        };
        // A worker shares the GPU with Firefox's compositor. Yielding JS
        // alone can leave an entire viewport of terrain ahead of the next
        // scroll frame. Keep at most one band of unfinished GPU work.
        const checkpoint = async () => {
          await waitForTerrainGPU(renderer.gl, undefined, yieldWorker);
          self.postMessage({ id, progress: true });
          await yieldWorker();
        };
        const bitmap = 'renderBitmap' in compositor ? await compositor.renderBitmap(resources, data.plan, checkpoint)
          : await renderWorkerViewport(data.plan, part => compositor.render(resources, part) as unknown as OffscreenCanvas, checkpoint);
        try {
          await waitForTerrainGPU(renderer.gl, undefined, yieldWorker);
          if (renderer.gl.getError()) throw new Error('GPU viewport draw failed');
          self.postMessage({ id, bitmap, renderMs: performance.now() - started }, [bitmap]);
        } catch (error) { bitmap.close(); throw error; }
      } else if (type === "render") {
        if (token !== activeToken || token !== latestToken)
          throw new DOMException("Obsolete terrain generation", "AbortError");
        resources.setPlane(data.plane);
        const canvas = resources.render(data.view);
        if (!canvas || renderer.gl.getError())
          throw new Error(renderer.failed || "Worker terrain draw failed");
        const bitmap = canvas.transferToImageBitmap();
        self.postMessage({ id, bitmap }, [bitmap]);
      } else if (type === "invalidate") {
        if (token === activeToken) {
          presentation?.dispose();
          presentation = undefined;
          resources.invalidate();
          activeToken = 0;
        }
        self.postMessage({ id });
      } else throw new Error(`Unknown terrain worker request: ${type}`);
    })
    .catch((error) => {
      self.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
        errorName: error instanceof Error ? error.name : undefined,
      });
    })
    .finally(() => {
      outstanding.delete(id);
      cancelled.delete(id);
    });
};
