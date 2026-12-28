import { unpackSceneInputs } from "./unpack-scene-inputs";
import type { WorkerScenes } from "./worker-scenes";
import { useParallelPipeline } from "./parallel-pipeline";

export type SceneAsset = { key: string; url: string; fullPixels: boolean; scenes: number };

function runDecoder(
  input: ArrayBuffer | SceneAsset,
  bytes: number,
  provenance: string,
  createWorker: () => Worker,
  progress?: (pixels?: Blob) => void,
): Promise<WorkerScenes> {
  return new Promise<WorkerScenes>((resolve, reject) => {
    let worker: Worker | undefined,
      timeout: ReturnType<typeof setTimeout> | undefined,
      settled = false;
    const download = !(input instanceof ArrayBuffer);
    const finish = (error?: Error, value?: WorkerScenes) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      // A successful remote decoder closes itself after draining its
      // optional cache write. Presentation does not wait on storage.
      if (error || !download) worker?.terminate();
      error ? reject(error) : resolve(value!);
    };
    try {
      worker = createWorker();
      const watch = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => finish(new Error("Prepared scene unpack timed out")), download ? 65000 : 30000);
      };
      watch();
      worker.onmessage = ({ data }) => {
        if (settled) return;
        if (data?.progress) { watch(); progress?.(data.pixels); return; }
        if (data?.error || !data?.scenes)
          finish(new Error(String(data?.error || "Missing unpacked scenes")));
        else finish(undefined, data.scenes);
      };
      worker.onerror = (event) => {
        event.preventDefault?.();
        finish(new Error(event.message || "Prepared scene worker failed"));
      };
      worker.onmessageerror = () =>
        finish(new Error("Prepared scene worker response could not be read"));
      if (download) worker.postMessage({ asset: input, provenance, bytes });
      else {
        const copy = input.slice(0);
        worker.postMessage({ compressed: copy, provenance, bytes }, [copy]);
      }
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** Start the cache lookup inside the decoder. The page can be busy
 * restoring a seed for several frames between each storage callback. */
export async function loadSceneAssetOffThread(asset: SceneAsset, bytes: number, provenance: string,
  createWorker: () => Worker, progress?: (pixels?: Blob) => void) {
  if (!useParallelPipeline()) return;
  try { return await runDecoder(asset, bytes, provenance, createWorker, progress); }
  catch { return; } // The page can still load an asset denied to workers.
}

/** Keep the small compressed input for a synchronous-environment fallback;
 * never keep a second copy of the expanded RGBA scene data. */
export async function loadSceneInputsOffThread(
  compressed: ArrayBuffer,
  bytes: number,
  provenance: string,
  createWorker: () => Worker,
): Promise<WorkerScenes> {
  try {
    return await runDecoder(compressed, bytes, provenance, createWorker);
  } catch {
    // Light maps must still work where Worker creation is unavailable/blocked.
    // The same strict decoder detects damaged assets in both execution modes.
    return unpackSceneInputs(compressed, bytes, provenance);
  }
}
