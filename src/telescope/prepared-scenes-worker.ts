import { unpackSceneInputs } from "./unpack-scene-inputs";
import { immutableTelescopeAssets } from './immutable-assets';
import type { SceneAsset } from './scene-input-loader';
import type { WorkerScenes } from './worker-scenes';

async function readAsset(asset: SceneAsset, bytes: number, provenance: string) {
  let decoded: WorkerScenes | undefined;
  const progress = () => self.postMessage({ progress: true });
  const check = async (input: ArrayBuffer, status: number) => {
    if (status < 200 || status >= 300) throw Error('Scene download failed');
    // Painters can unpack the same bytes in parallel with this decoder.
    // This is only a candidate. Each consumer verifies the pack itself.
    if (asset.key === 'prepared-scenes/pixels') {
      try { self.postMessage({ progress: true, pixels: new Blob([input]) }); }
      catch { /* The page can still use the decoded scenes. */ }
    }
    const value = await unpackSceneInputs(input, bytes, provenance);
    if (value.fullPixels !== asset.fullPixels || Object.keys(value.data).length !== asset.scenes)
      throw Error('Prepared scene count or fork mismatch');
    decoded = value;
  };
  const input = await immutableTelescopeAssets.fetchPage(asset.key, provenance, async (signal, monitor) =>
    monitor(await fetch(asset.url, { cache: 'force-cache', signal,
      priority: asset.key === 'prepared-scenes/pixels' ? 'high' : 'auto' }), progress), check);
  if (!decoded) await check(input, 200);
  return decoded!;
}

self.onmessage = async ({
  data,
}: MessageEvent<{
  compressed?: ArrayBuffer;
  asset?: SceneAsset;
  provenance: string;
  bytes: number;
}>) => {
  try {
    const scenes = data.asset ? await readAsset(data.asset, data.bytes, data.provenance)
      : await unpackSceneInputs(data.compressed!, data.bytes, data.provenance);
    const buffers = new Set<ArrayBuffer>();
    function collect(value: any): void {
      if (ArrayBuffer.isView(value)) {
        buffers.add(value.buffer as ArrayBuffer);
        return;
      }
      if (value && typeof value === "object")
        for (const child of Object.values(value)) collect(child);
    }
    collect(scenes);
    (self as unknown as DedicatedWorkerGlobalScope).postMessage({ scenes }, [
      ...buffers,
    ]);
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (data.asset) {
      await immutableTelescopeAssets.flushWrites();
      (self as unknown as DedicatedWorkerGlobalScope).close();
    }
  }
};
