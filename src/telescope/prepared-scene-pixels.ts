import type { SceneArt, FlatSceneArt } from './scene-art-pack';
import { packs, provenance } from 'virtual:noitamap-scene-assets';
import { immutableTelescopeAssets, revisionedAssetUrl } from './immutable-assets';
import { loadSceneInputsOffThread } from './scene-input-loader';
import SceneWorker from './prepared-scenes-worker?worker';
import { decodeScenePixelRuns, type ScenePixelRuns } from './scene-pixel-runs';

let pending: Promise<Record<string, ScenePixelRuns> | null> | undefined;
type PreparedPixels = ScenePixelRuns & { bits?: Uint8Array; airBits?: Uint8Array; art?: SceneArt };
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

let progress = -Infinity;

async function downloadPixels(url: string, observe: boolean) {
  const response = await fetch(url, {
    cache: 'force-cache', priority: 'high', signal: AbortSignal.timeout(30000),
  });
  if (!observe || !response.ok || !response.body || typeof TransformStream === 'undefined') return response;
  const monitor = new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      if (bytes.length) progress = performance.now();
      controller.enqueue(bytes);
    },
  });
  return new Response(response.body.pipeThrough(monitor), response);
}

/** Optional fast path: the original PNG decoder remains available if this
 * asset cannot load. A failure is shared, never retried once per scene. */
export function prepareScenePixelInputs(inline = false): Promise<Record<string, ScenePixelRuns> | null> {
  return pending ??= (async () => {
    const pack = packs.pixels;
    const response = await immutableTelescopeAssets.fetch('prepared-scenes/pixels', provenance,
      () => downloadPixels(revisionedAssetUrl(pack.url, provenance), !inline));
    if (!response.ok) throw new Error(`Prepared scene pixels: HTTP ${response.status}`);
    const data = await response.arrayBuffer();
    progress = performance.now();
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

let joined: Promise<void> | undefined;

/** When the same pixels are already arriving, avoid competing with that
 * transfer by fetching a second archive. Share one stall timeout across
 * scenes. A slow connection that is still delivering bytes gets to finish
 * within the original request timeout. */
export function joinScenePixelInputs() {
  if (!pending || ready) return;
  return joined ??= new Promise<void>(resolve => {
    const idle = 1500;
    const check = () => {
      const remaining = idle - (performance.now() - progress);
      if (remaining > 0) timer = setTimeout(check, Math.ceil(remaining));
      else resolve();
    };
    let timer = setTimeout(check, idle);
    void pending!.then(() => { clearTimeout(timer); resolve(); });
  });
}

/** Reconstruct only requested images. The POI workers stay pixel-free. */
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

function image(record: ScenePixelRuns) {
  const rgba = decodeScenePixelRuns(record);
  return new ImageData(new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.byteLength),
    record.width, record.height);
}

/** The painter consumes some visual pixels when tinting liquid cells. Each
 * request expands into a new buffer, leaving the shared pack immutable. */
export function preparedArtLayer(key: string, kind: 'visual' | 'background', path: string, preserveAlpha: boolean) {
  const layer = ready?.[key]?.art?.[kind];
  if (!layer || layer.path !== path || layer.preserveAlpha !== preserveAlpha) return;
  try { return image(layer); }
  catch { return; }
}

type PlacedScene = { key: string; name: string; variantKey?: string; imgElement?: unknown; width: number; height: number };
type Layers = { background: boolean; mid: boolean; visual: boolean };

export function preparedSceneArt(scene: PlacedScene, settings: {
  layers: Layers; layerOverrides: Record<string, Partial<Layers>>;
}) {
  const { key, name, width, height, variantKey } = scene;
  const flat = ready?.[key]?.art?.flat;
  if (!flat || scene.imgElement || flat.width !== width || flat.height !== height) return;
  const split = key.indexOf('/');
  if (split < 1 || name !== key.slice(split + 1) || (variantKey && variantKey !== 'biome=' + key.slice(0, split))) return;
  const custom = settings.layerOverrides[name] ?? settings.layerOverrides[key];
  const { background, mid, visual } = custom ? { ...settings.layers, ...custom } : settings.layers;
  if (background && mid && visual) return flat;
}

export async function openPreparedArt(record: FlatSceneArt) {
  try {
    const blob = new Blob([record.bytes as Uint8Array<ArrayBuffer>], { type: 'image/png' });
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width === record.width && bitmap.height === record.height) return { bitmap, blob };
    bitmap.close();
  } catch { /* The ordinary scene painter is available on decode failure. */ }
}
