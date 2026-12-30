import { markCompiledScan } from './scene-corners';
import { packWorkerLayout, type FillBatch } from './worker-layout';
import { packWorkerScenes, slimWorkerScene } from './worker-scene-transfer';
import { layoutSnapshot, overlapSnapshot, worldSnapshot } from './snapshot-inputs';
import { preparePageIDs } from './generation-page';
import { receiveWorldKernel, prepareWorldKernel } from './world-kernel';
import { packWorldPOIs } from './worker-results';
import { loadWangTemplates } from "./wang-templates";
import { primeAssetPage } from '../data-archive';
import { wangPage } from 'virtual:noitamap-telescope-templates';
import { installPreparedScenes, prepareSceneInputs } from './prepared-scenes';
import { installWorkerScenes } from "./worker-scenes";
import { scanWorldSpawns } from "./scan-world-spawns";
import { bottomElevatorColumns } from './terrain-elevator';
import { isWorkerSpawns, packWorkerSpawns, unpackWorkerSpawns } from "./worker-spawns";
import { applyWorldUnlocks, loadWorldScanner } from '../worldgen/scanner';
import { compileRegularWorld } from './compile-regular-world';

const scenesReady = new Set<boolean>();
const clipPlanes: Uint8Array[] = [];
let loadingTemplates: Promise<void> | undefined;

let pendingGeneration = Promise.resolve();
self.onmessage = (e) => {
  if (receiveWorldKernel(e.data)) return;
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
    if (e.data.kind === 'entrance-gravity') {
      phase = 'settling open entrances';
      const { solveEntrances } = await import('../liquids/simulation/entrance-samples');
      const patches = await solveEntrances(e.data.job);
      const transfer = patches.flatMap(p => [p.edits.buffer, p.before.buffer] as ArrayBuffer[]);
      self.postMessage({ success: true, requestId: e.data.requestId, pw: e.data.pw, patches }, transfer);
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
      // Either side scanner can become the snapshot writer. Load the module
      // while waiting for spawn rows, without opening the database yet.
      if (overlapSnapshot && e.data.prepareSnapshot) void import('./snapshot-storage').catch(() => {});
      phase = 'receiving layout';
      const packet = await readLayoutRows(e.data.spawnInput, e.data.seed);
      e.data.tileSpawns = packet.spawns;
      e.data.elevatorColumns = packet.elevators;
    }
    const { biomeData, tileSpawns, seed, ngPlus, pw, gameMode, perks, skipCosmeticScenes, unlocks, dailySeed, elevatorColumns = [] } = e.data;

    // Start compilation under the immutable inputs. An unavailable module
    // must never hold up the JavaScript path or the side-world scanners.
    void prepareWorldKernel();
    if (e.data.eagerLayout && e.data.fullPixels && e.data.prepareOnly) {
      // Only the layout owner consumes this page. Overlap its verified
      // download with the template modules, without starting another scan.
      if (wangPage && typeof DecompressionStream === 'function' &&
          new Uint8Array(new Uint32Array([1]).buffer)[0] === 1) primeAssetPage(wangPage.pages[0]);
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
    const rules = await loadWorldScanner(!!e.data.fullPixels);
    const { updateSettings, loadPixelSceneData } = rules;
    applyWorldUnlocks(rules, dailySeed, unlocks);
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
    }, e.data.calendar);

    if (e.data.kind === "layout") {
      phase = "generating the world layout";
      const config = rules.GENERATOR_CONFIG;
      for (const biome of Object.values(config) as any[]) biome.enabled = true;
      // Join optional work, then retry only files without decoded wangData.
      if (loadingTemplates) { await loadingTemplates; loadingTemplates = undefined; }
      await loadWangTemplates(config, rules.loadPNG);
      const { pixels, w, h } = e.data;
      const compact = e.data.compactLayout && e.data.fullPixels && ngPlus === 0 && gameMode === 'normal';
      const fills: FillBatch[] | undefined = compact ? [] : undefined;
      const scan = rules.createWorkerScan?.(ngPlus > 0, gameMode);
      const layers = await rules.generateBiomeTiles(pixels, w, h, config, seed, ngPlus, 0, gameMode, null, fills, scan);
      const spawns = scan?.finish() ?? rules.prescanWorkerRows?.(layers, ngPlus > 0, gameMode) ??
        packWorkerSpawns(rules.prescanSpawnFunctions(layers, ngPlus > 0, gameMode));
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
      const packed = compact ? packWorkerLayout(layers, fills) : undefined;
      if (fills?.length && !packed) throw Error('Unsupported generated fill layout');
      let packSnapshot: (() => void) | undefined;
      const snapshot = e.data.prepareSnapshot ? layoutSnapshot(seed, packed?.layers ?? layers, packed?.fills,
        overlapSnapshot ? prepare => { packSnapshot = prepare; } : undefined) : undefined;
      if (packed) transfer.add(packed.fills.entries.buffer);
      self.postMessage({ success: true, requestId: e.data.requestId, pw, layers: packed?.layers ?? layers,
        ...(packed && { packedFills: packed.fills }), spawns, snapshot },
        snapshot ? [...transfer, snapshot] : [...transfer]);
      if (e.data.follow) {
        // Re-enter normal setup to install this world's unlock and seed
        // settings. Do not wait for the page to process the layout reply.
        const { requestId, compactEnemies, compactScenes } = e.data;
        await generateParallelWorld({ data: { ...e.data.follow, requestId, compactEnemies, compactScenes,
          tileSpawns: spawns, elevatorColumns: elevators } } as MessageEvent);
        // Both foreground packets are out. Compress only the cache copy
        // while the page and the side workers prepare the first frame.
        packSnapshot?.();
      }
      return;
    }

    // Populate worker's pixel scene cache before performing generation
    phase = "loading pixel scenes";
    if (e.data.workerScenes) {
      installWorkerScenes(rules, e.data.workerScenes, !!e.data.fullPixels);
      scenesReady.add(!!e.data.fullPixels);
    } else if (!scenesReady.has(!!e.data.fullPixels)) {
      // Inflate/expand directly on this PW thread. No nested decode worker and
      // no hundreds-of-MB main-thread scene snapshot clone on a cold seed.
      try {
        await installPreparedScenes(rules, !!e.data.fullPixels, true);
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
        await loadWangTemplates(rules.GENERATOR_CONFIG, rules.loadPNG, new AbortController().signal);
      }
      self.postMessage({ success: true, requestId: e.data.requestId, pw, pois: [], pixelScenes: [] });
      return;
    }
    // Placement uses immutable metadata. Only the renderer owns recolored pixels.
    phase = "scanning main-plane spawns";
    if (e.data.kind === 'compile' && e.data.fullPixels && ngPlus === 0 && gameMode === 'normal' && !dailySeed)
      markCompiledScan(biomeData);
    const projected = rules.projectWorkerSpawns?.(
      tileSpawns, biomeData, pw, ngPlus > 0 || gameMode === "nightmare", elevatorColumns, seed, ngPlus,
    );
    if (projected && e.data.compactEnemies) projected.compactEnemies = e.data.kind === 'compile' ? 'inventory' : true;
    const { pois: combinedPois, pixelScenes, surfaceSceneCount } = await scanWorldSpawns(
      { biomeData, tileSpawns: projected ?? unpackWorkerSpawns(tileSpawns), seed, ngPlus, pw, gameMode, perks, skipCosmeticScenes, dailySeed, elevatorColumns },
      rules,
    );

    if (e.data.kind === 'compile') {
      phase = 'compiling the final world';
      const { scenes, count, pages, transfer } = compileRegularWorld(e.data, rules, combinedPois, pixelScenes);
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
