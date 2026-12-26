import { packs, provenance } from "virtual:noitamap-scene-assets";
import { installWorkerScenes, type WorkerScenes } from "./worker-scenes";
import { openingWorker } from '../opening-workers';
import { unpackSceneInputs } from "./unpack-scene-inputs";
import { loadSceneAssetOffThread, loadSceneInputsOffThread } from "./scene-input-loader";
import {
  immutableTelescopeAssets,
  revisionedAssetUrl,
} from "./immutable-assets";

const pending = new Map<boolean | 'placement', Promise<WorkerScenes>>();

/** Seed-independent download/unpack is coalesced for the tab. No seed change
 * can invalidate it; rejected loads are retriable rather than cached forever. */
export function prepareSceneInputs(
  fullPixels: boolean,
  inline = false,
): Promise<WorkerScenes> {
  const pack = packs[fullPixels ? "full" : "approx"];
  const loadPlacement = inline && fullPixels && pack.loadPlacement;
  const slot = loadPlacement ? 'placement' : fullPixels;
  const prior = pending.get(slot);
  if (prior) return prior;
  const promise = (async () => {
    if (loadPlacement) {
      try {
        const scenes = await loadPlacement();
        const keys = scenes && Object.keys(scenes.data);
        if (scenes?.fullPixels && scenes.version === 1 && keys?.length === pack.scenes &&
            keys.every(key => Array.isArray(scenes.spawns[key])))
          return scenes;
      } catch { /* Fall through to the complete, verified scene pack. */ }
    }
    const key = `prepared-scenes/${fullPixels ? "full" : "approx"}`;
    const url = () => revisionedAssetUrl(pack.url, provenance);
    if (!inline && fullPixels) {
      const scenes = await loadSceneAssetOffThread({ key, url: url(), fullPixels, scenes: pack.scenes },
        pack.bytes, provenance, () => openingWorker('scenes'));
      if (scenes) return scenes;
    }
    const compressed = await immutableTelescopeAssets.fetchBytes(
      key,
      provenance,
      signal =>
        fetch(url(), {
          signal,
          cache: "force-cache",
        }),
    );
    // Inflate, JSON parsing and material-mask expansion execute off the UI
    // thread. Transfer input and every unique output buffer instead of cloning.
    const scenes = inline
      ? await unpackSceneInputs(compressed, pack.bytes, provenance)
      : await loadSceneInputsOffThread(
          compressed,
          pack.bytes,
          provenance,
          () => openingWorker('scenes'),
        );
    if (
      scenes.fullPixels !== fullPixels ||
      Object.keys(scenes.data).length !== pack.scenes
    )
      throw new Error("Prepared scene fork/count mismatch");
    return scenes;
  })();
  pending.set(slot, promise);
  void promise.catch(() => {
    if (pending.get(slot) === promise) pending.delete(slot);
  });
  return promise;
}

export async function installPreparedScenes(
  sceneModule: any,
  fullPixels: boolean,
  inline = false,
): Promise<void> {
  // Placement workers consume scene metadata only. A renderer that paints
  // material pixels owns the separate atlas and band table initialization.
  installWorkerScenes(
    sceneModule,
    await prepareSceneInputs(fullPixels, inline),
    fullPixels,
  );
}
