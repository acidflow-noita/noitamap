import { markCompiledScan } from './scene-corners';
import { packWorkerLayout } from './worker-layout';
import { packWorkerScenes, slimWorkerScene } from './worker-scene-transfer';
import { layoutSnapshot, worldSnapshot } from './snapshot-inputs';
import { preparePageIDs } from './generation-page';
import { prepareWorldKernel } from './world-kernel';
import './worker-dom';
import { packWorldPOIs } from './worker-results';
import { loadWangTemplates } from "./wang-templates";
import { installPreparedScenes, prepareSceneInputs } from './prepared-scenes';
import { installWorkerScenes } from "./worker-scenes";
import { scanWorldSpawns } from "./scan-world-spawns";
import { bottomElevatorColumns } from './terrain-elevator';
import { isWorkerSpawns, packWorkerSpawns, unpackWorkerSpawns } from "./worker-spawns";
import { loadWorkerTelescopeModules } from "./load-worker-telescope";
import { installTelescopeShim } from "./telescope-dom-shim";
import { installFetchInterceptor } from "./telescope-data-bridge";

// We MUST install shims synchronously BEFORE any dynamic imports hit top-level await!
installTelescopeShim();
// Dedicated workers have no HTMLImageElement. Keep DOM image interception
// and its PNG encoder in the page's initialization.
installFetchInterceptor();

const scenesReady = new Set<boolean>();
const clipPlanes: Uint8Array[] = [];
let loadingTemplates: Promise<void> | undefined;

let pendingGeneration = Promise.resolve();
self.onmessage = (e) => {
  const pending = pendingGeneration.then(() => generateParallelWorld(e));
  pendingGeneration = pending.catch(() => {});
  return pending;
};

/** A single inbox belongs to a single scan. The pool cancels the
 * recipient if its producer fails and owns the request timeout. */
function readLayoutRows(port: MessagePort, seed: number) {
  return new Promise<{ spawns: import('./worker-spawns').WorkerSpawns; elevators: number[] }>((resolve, reject) => {
    port.onmessageerror = () => reject(new Error('Could not read layout packet'));
    port.onmessage = ({ data }) => {
      if (data?.seed !== seed || !isWorkerSpawns(data.spawns) || !Array.isArray(data.elevators))
        return reject(new Error('Invalid layout packet'));
      try { port.postMessage(true); } catch { /* The sender can also retire on timeout. */ }
      resolve(data);
    };
  }).finally(() => port.close());
}

async function generateParallelWorld(e: MessageEvent): Promise<void> {
  let phase = "initializing worker modules";
  try {
    if (e.data.kind === 'snapshot') {
      phase = 'saving the generated world';
      const { writePackedSnapshot } = await import('./snapshot-storage');
      const saved = await writePackedSnapshot(e.data.snapshot);
      self.postMessage({ success: true, requestId: e.data.requestId, pw: e.data.pw, saved });
      return;
    }
    if (e.data.kind === 'clip-data') {
      phase = 'packing scene masks';
      const [{ unpackClipInputs, resolveClipInputs }, { packViewportClipping, saveViewportClipping }, { compileViewportClipping }] = await Promise.all([
        import('./clipping-transfer'), import('./gpu-viewport-compositor'), import('./compiled-clipping'),
      ]);
      const inputs = resolveClipInputs(e.data.inputs, clipPlanes);
      const native = compileViewportClipping(inputs, e.data.bounds);
      const packed = native ?? await packViewportClipping(unpackClipInputs(inputs), e.data.bounds, new AbortController().signal, true);
      if (native && inputs.worldCacheKey) await saveViewportClipping(inputs.worldCacheKey, e.data.bounds, inputs.clippingVariant, native);
      self.postMessage({ success: true, requestId: e.data.requestId, pw: e.data.pw, packed }, [packed.data.buffer]);
      return;
    }
    if (e.data.spawnInput) {
      phase = 'receiving layout';
      const packet = await readLayoutRows(e.data.spawnInput, e.data.seed);
      e.data.tileSpawns = packet.spawns;
      e.data.elevatorColumns = packet.elevators;
    }
    const { biomeData, tileSpawns, seed, ngPlus, pw, gameMode, perks, skipCosmeticScenes, unlocks, dailySeed, elevatorColumns = [] } = e.data;

    // Install matching runtime-data routes before evaluating either fork.
    installFetchInterceptor(!!e.data.fullPixels);
    // Start compilation under the immutable inputs. An unavailable module
    // must never hold up the JavaScript path or the side-world scanners.
    void prepareWorldKernel();
    if (e.data.eagerLayout && e.data.fullPixels && e.data.prepareOnly) {
      // Start the immutable template inputs before the worker barrel waits
      // for palettes and scenes. Neither of these two modules runs the RNG.
      loadingTemplates = Promise.all([
        import("noita-telescope-full-pixels/generator_config.js"),
        import("noita-telescope-full-pixels/png_sanitizer.js"),
      ]).then(([config, png]) => loadWangTemplates(config.GENERATOR_CONFIG, png.loadPNG))
        .catch(error => console.warn("[PW worker] Retrying Wang inputs at layout:", error));
    }
    if (e.data.fullPixels && e.data.prepareOnly && !e.data.workerScenes && !scenesReady.has(true)) {
      // The placement catalogue only depends on its versioned URL.
      // Installation still waits for the worker's settings and full fork.
      void prepareSceneInputs(true, true).catch(() => {}); // installPreparedScenes retries on demand.
    }
    const modules = await loadWorkerTelescopeModules(!!e.data.fullPixels);
    const { scanSpawnFunctions, getSpecialPoIs } = modules.poiScannerMod;
    const { addStaticPixelScenes } = modules.staticSpawnsMod;
    const { updateSettings } = modules.settingsMod;
    const { loadPixelSceneData } = modules.pixelSceneMod;
    const { setUnlocks, UNLOCKABLES } = modules.unlocksMod;

    // Mirror telescope-adapter's setUnlocks logic so side PWs roll wand/chest
    // spell pools against the same unlock set as PW 0.
    if (dailySeed || unlocks == null) {
      setUnlocks(Object.keys(UNLOCKABLES));
    } else {
      setUnlocks(unlocks);
    }

    // Initialize required telescope settings — must mirror the main-thread
    // init in telescope-adapter.ts. Missing `showEnemies: true` here was why
    // creatures did not spawn in side PWs generated by this worker.
    updateSettings({
      gameMode,
      skipCosmeticScenes,
      clearSpawnPixels: true,
      recolorMaterials: true,
      enableEdgeNoise: true,
      fixHolyMountainEdgeNoise: true,
      enableStaticPixelScenes: 'all',
      excludeTaikasauva: false,
      excludeEdgeCases: false,
      showEnemies: true,
    });

    if (e.data.kind === "layout") {
      phase = "generating the world layout";
      const config = modules.genConfigMod.GENERATOR_CONFIG;
      for (const biome of Object.values(config) as any[]) biome.enabled = true;
      // Join optional work, then retry only files without decoded wangData.
      if (loadingTemplates) { await loadingTemplates; loadingTemplates = undefined; }
      await loadWangTemplates(config, modules.pngSanitizerMod.loadPNG);
      const { pixels, w, h } = e.data;
      const layers = await modules.tileGenMod.generateBiomeTiles(pixels, w, h, config, seed, ngPlus, 0, gameMode);
      const spawns = modules.poiScannerMod.prescanWorkerRows?.(layers, ngPlus > 0, gameMode) ??
        packWorkerSpawns(modules.poiScannerMod.prescanSpawnFunctions(layers, ngPlus > 0, gameMode));
      const elevators = e.data.outputs && bottomElevatorColumns(layers, pixels, w);
      if (e.data.outputs) {
        // Closing the sending end immediately can drop unread messages
        // in Firefox. Wait for the receiver or the pool's timeout.
        for (const port of e.data.outputs as MessagePort[]) {
          const timer = setTimeout(() => port.close(), 60000);
          port.onmessage = () => { clearTimeout(timer); port.close(); };
          port.postMessage({ seed, spawns, elevators });
        }
      }
      const transfer = new Set<ArrayBuffer>();
      // The chained scan still consumes these rows. Keep its buffer
      // here while sending the ordinary copy for page-side retries.
      if (!e.data.follow && !Array.isArray(spawns)) transfer.add(spawns.rows.buffer as ArrayBuffer);
      for (const layer of layers) {
        if (layer.buffer?.buffer) transfer.add(layer.buffer.buffer);
        if (layer.tileIndices?.buffer) transfer.add(layer.tileIndices.buffer);
      }
      const packed = e.data.compactLayout && e.data.fullPixels && ngPlus === 0 && gameMode === 'normal'
        ? packWorkerLayout(layers) : undefined;
      const snapshot = e.data.prepareSnapshot ? layoutSnapshot(seed, packed?.layers ?? layers, packed?.fills) : undefined;
      if (packed) transfer.add(packed.fills.entries.buffer);
      self.postMessage({ success: true, requestId: e.data.requestId, pw, layers: packed?.layers ?? layers,
        ...(packed && { packedFills: packed.fills }), spawns, snapshot },
        snapshot ? [...transfer, snapshot] : [...transfer]);
      if (e.data.follow) {
        // Re-enter normal setup to install this world's unlock and seed
        // settings. Do not wait for the page to process the layout reply.
        const { requestId, compactEnemies, compactScenes } = e.data;
        return generateParallelWorld({ data: { ...e.data.follow, requestId, compactEnemies, compactScenes,
          tileSpawns: spawns, elevatorColumns: elevators } } as MessageEvent);
      }
      return;
    }

    // Populate worker's pixel scene cache before performing generation
    phase = "loading pixel scenes";
    if (e.data.workerScenes) {
      installWorkerScenes(modules.pixelSceneMod, e.data.workerScenes, !!e.data.fullPixels);
      scenesReady.add(!!e.data.fullPixels);
    } else if (!scenesReady.has(!!e.data.fullPixels)) {
      // Inflate/expand directly on this PW thread. No nested decode worker and
      // no hundreds-of-MB main-thread scene snapshot clone on a cold seed.
      try {
        await installPreparedScenes(modules.pixelSceneMod, !!e.data.fullPixels, true);
      } catch (error) {
        console.warn('[PW worker] Prepared scenes unavailable; loading archives:', error);
        await loadPixelSceneData();
      }
      scenesReady.add(!!e.data.fullPixels);
    }
    if (e.data.prepareOnly) {
      if (e.data.warmLayout) {
        phase = "loading Wang templates";
        // Background mode decodes one template at a time. The pool terminates
        // this entire worker immediately when the Daily receives input.
        await loadWangTemplates(modules.genConfigMod.GENERATOR_CONFIG, modules.pngSanitizerMod.loadPNG, new AbortController().signal);
      }
      self.postMessage({ success: true, requestId: e.data.requestId, pw, pois: [], pixelScenes: [] });
      return;
    }
    // Raw scenes/spawns are immutable, but recolors can depend on the seed and
    // destination biome. Bound memory and prevent stale variants on reuse.
    modules.pixelSceneMod.clearPixelSceneBitmapCache?.();
    for (const scene of Object.values(modules.pixelSceneMod.PIXEL_SCENE_DATA) as any[]) scene.variants = {};

    if (pw === 0 && e.data.recolor) {
      Object.assign(modules.appMod.app, e.data.recolor, { ngPlusCount: ngPlus, gameMode, biomeData });
    }
    phase = "scanning main-plane spawns";
    if (e.data.kind === 'compile' && e.data.fullPixels && ngPlus === 0 && gameMode === 'normal' && !dailySeed)
      markCompiledScan(biomeData);
    const projected = modules.poiScannerMod.projectWorkerSpawns?.(
      tileSpawns, biomeData, pw, ngPlus > 0 || gameMode === "nightmare", elevatorColumns, seed, ngPlus,
    );
    if (projected && e.data.compactEnemies) projected.compactEnemies = true;
    const { pois: combinedPois, pixelScenes, surfaceSceneCount } = await scanWorldSpawns(
      { biomeData, tileSpawns: projected ?? unpackWorkerSpawns(tileSpawns), seed, ngPlus, pw, gameMode, perks, skipCosmeticScenes, dailySeed, elevatorColumns },
      { scanSpawnFunctions, getSpecialPoIs, addStaticPixelScenes },
    );

    if (e.data.kind === 'compile') {
      phase = 'compiling the final world';
      const compile: typeof import('./compile-regular-world').compileRegularWorld = modules.compileRegularWorld;
      const { scenes, count, pages, transfer } = compile(e.data, modules, combinedPois, pixelScenes);
      const port = e.data.markerPort as MessagePort | undefined;
      if (port) {
        // This is the marker worker's original structured clone. Send
        // before scene encoding and link formatting, keeping our buffers
        // for the public POIs. The recipient acknowledges its own packet.
        const timer = setTimeout(() => port.close(), 5000);
        port.onmessage = () => { clearTimeout(timer); port.close(); };
        try { port.postMessage({ seed, pw, count, pages }); }
        catch { clearTimeout(timer); port.close(); }
      }
      const snapshot = e.data.prepareSnapshot ? worldSnapshot(seed, pw, count, pages, scenes) : undefined;
      const ids = pages.map(preparePageIDs);
      for (const bytes of ids) if (bytes) transfer.push(bytes.buffer);
      const placements = packWorkerScenes(scenes);
      if (placements) transfer.push(placements.packed.sites.buffer as ArrayBuffer);
      self.postMessage({
        success: true, requestId: e.data.requestId, pw, count, pages, surfaceSceneCount, snapshot, ids,
        ...(placements && { packedScenes: placements.packed }),
        pixelScenes: placements?.raw ?? scenes.map(slimWorkerScene),
      }, snapshot ? [...transfer, snapshot] : transfer);
      return;
    }

    // The viewer restores image handles from its own scene catalogue.
    // Keep explicit opt-in for callers that consume the original message.
    const placements = e.data.compactScenes ? packWorkerScenes(pixelScenes) : undefined;
    const slimPixelScenes = placements?.raw ?? pixelScenes.map(slimWorkerScene);
    // Return the payload back to main thread to apply Wand patching and boss patching
    phase = "posting worker results";
    const compact = e.data.compactEnemies ? packWorldPOIs(combinedPois) : undefined;
    self.postMessage({
      success: true,
      requestId: e.data.requestId,
      pw,
      pois: compact?.raw ?? combinedPois,
      ...(compact && { packedEnemies: compact.packed }),
      surfaceSceneCount,
      ...(placements && { packedScenes: placements.packed }),
      pixelScenes: slimPixelScenes
    }, [...(compact ? [compact.packed.numbers.buffer] : []),
      ...(placements ? [placements.packed.sites.buffer] : [])]);
  } catch (error) {
    self.postMessage({
      success: false,
      requestId: e.data.requestId,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      phase,
      pw: e.data.pw,
      fullPixels: !!e.data.fullPixels,
    });
  }
}
