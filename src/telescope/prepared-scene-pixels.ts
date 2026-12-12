import { packs, provenance } from 'virtual:noitamap-scene-assets';
import { immutableTelescopeAssets, revisionedAssetUrl } from './immutable-assets';
import { loadSceneInputsOffThread } from './scene-input-loader';
import SceneWorker from './prepared-scenes-worker?worker';
import { decodeScenePixelRuns, type ScenePixelRuns } from './scene-pixel-runs';

let pending: Promise<Record<string, ScenePixelRuns> | null> | undefined;
type PreparedPixels = ScenePixelRuns & { bits?: Uint8Array; airBits?: Uint8Array };
let ready: Record<string, PreparedPixels> | undefined;

/** Never wait for the optional download or substitute a different source.
 * The fallback reads the authoritative pixels when this scene isn't packed. */
export function preparedSceneMask(key: string, scene: { width: number; height: number } | null) {
  const record = ready?.[key];
  if (!scene || !record || record.width !== scene.width || record.height !== scene.height ||
      record.width < 2 || record.height < 2) return;
  const { width, height, bits, airBits } = record;
  const expected = Math.ceil(width * height / 8);
  if (!(bits instanceof Uint8Array) || !(airBits instanceof Uint8Array)
    || bits.length !== expected || airBits.length !== expected) return;
  return { width, height, bits, airBits };
}

/** Optional fast path: the original PNG decoder remains available if this
 * asset cannot load. A failure is shared, never retried once per scene. */
export function prepareScenePixelInputs(inline = false): Promise<Record<string, ScenePixelRuns> | null> {
  return pending ??= (async () => {
    const pack = packs.pixels;
    const response = await immutableTelescopeAssets.fetch('prepared-scenes/pixels', provenance,
      () => fetch(revisionedAssetUrl(pack.url, provenance), {
        cache: 'force-cache', signal: AbortSignal.timeout(30000),
      }));
    if (!response.ok) throw new Error(`Prepared scene pixels: HTTP ${response.status}`);
    const data = await response.arrayBuffer();
    const result = inline
      ? await (await import('./unpack-scene-inputs')).unpackSceneInputs(data, pack.bytes, provenance)
      : await loadSceneInputsOffThread(data, pack.bytes, provenance, () => new SceneWorker());
    if (!result.fullPixels || Object.keys(result.data).length !== pack.scenes)
      throw new Error('Prepared scene pixel count differs');
    ready = result.data as Record<string, ScenePixelRuns>;
    return ready;
  })().catch(error => {
    console.warn('[Telescope] Prepared scene pixels unavailable; using original PNGs:', error);
    return null;
  });
}

/** Reconstruct only requested images; metadata/PW workers stay pixel-free.
 * A slow/missing optional download must never delay the original PNG path. */
export function restorePreparedScenePixels(key: string, target: any): void {
  const record = ready?.[key];
  if (!record || ArrayBuffer.isView(target.imgElement)) return;
  try {
    if (record.width !== target.width || record.height !== target.height)
      throw new Error('Prepared scene pixel dimensions differ');
    target.imgElement = decodeScenePixelRuns(record);
  } catch (error) {
    console.warn('[Telescope] Prepared scene pixels rejected; using original PNG:', key, error);
  }
}
