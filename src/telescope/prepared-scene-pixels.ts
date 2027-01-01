import type { SceneArt } from './scene-art-pack';
import { packs, provenance } from 'virtual:noitamap-scene-assets';
import { immutableTelescopeAssets, revisionedAssetUrl } from './immutable-assets';
import { loadSceneAssetOffThread, loadSceneInputsOffThread } from './scene-input-loader';
import { unpackSceneInputs } from './unpack-scene-inputs';
import { openingWorker } from '../opening-workers';
import { decodeScenePixelRuns, type ScenePixelRuns } from './scene-pixel-runs';

let pending: Promise<Record<string, ScenePixelRuns> | null> | undefined;
type PreparedPixels = ScenePixelRuns & { bits?: Uint8Array; airBits?: Uint8Array; art?: SceneArt };
let ready: Record<string, PreparedPixels> | undefined;

/** Borrow the already decoded run table without expanding the scene to RGBA. */
export function preparedSceneRuns(key: string) {
  return ready?.[key];
}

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

// The decoder and every painter have separate in-memory caches. Keep one
// immutable archive per page, including across pool replacement and reseeds.
type Receiver = (archive?: Blob) => void;
const waiting = new Set<Receiver>();
let archive: Blob | undefined;
function publishArchive(blob?: Blob) {
  archive = blob;
  for (const receive of waiting) receive(blob);
  waiting.clear();
}

export function requestScenePixelArchive(receive: Receiver) {
  if (archive) { receive(archive); return; }
  waiting.add(receive);
  void prepareScenePixelInputs().then(() => {
    // A decoder without Blob support can still return a usable catalogue.
    if (waiting.size) publishArchive(archive);
  });
  return () => { waiting.delete(receive); };
}

/** Optional fast path: the original PNG decoder remains available if this
 * asset cannot load. A failure is shared, never retried once per scene. */
export function prepareScenePixelInputs(inline = false, source?: Promise<Blob | undefined>): Promise<Record<string, ScenePixelRuns> | null> {
  return pending ??= (async () => {
    const pack = packs.pixels;
    const key = 'prepared-scenes/pixels', url = revisionedAssetUrl(pack.url, provenance);
    if (inline && source) {
      try {
        const blob = await source;
        if (blob) {
          const result = await unpackSceneInputs(await blob.arrayBuffer(), pack.bytes, provenance);
          if (result.fullPixels && Object.keys(result.data).length === pack.scenes)
            return ready = result.data as Record<string, ScenePixelRuns>;
        }
      } catch { /* Missing or malformed transfers use the ordinary asset path. */ }
    }
    if (!inline) {
      const scenes = await loadSceneAssetOffThread({ key, url, fullPixels: true, scenes: pack.scenes },
        pack.bytes, provenance, () => openingWorker('pixels'), pixels => {
          progress = performance.now();
          if (pixels instanceof Blob) publishArchive(pixels);
        });
      if (scenes) return ready = scenes.data as Record<string, ScenePixelRuns>;
    }
    const data = await immutableTelescopeAssets.fetchBytes(key, provenance,
      async (signal, monitor) => {
        const response = await fetch(url,
          { cache: 'force-cache', priority: 'high', signal });
        return monitor(response, inline ? undefined : time => { progress = time; });
      });
    progress = performance.now();
    if (!inline) publishArchive(new Blob([data]));
    const result = inline
      ? await unpackSceneInputs(data, pack.bytes, provenance)
      : await loadSceneInputsOffThread(data, pack.bytes, provenance, () => openingWorker('pixels'));
    if (!result.fullPixels || Object.keys(result.data).length !== pack.scenes)
      throw new Error('Prepared scene pixel count differs');
    ready = result.data as Record<string, ScenePixelRuns>;
    return ready;
  })().catch(error => {
    if (!inline) publishArchive();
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
export function preparedArtLayer(key: string, kind: 'visual' | 'background' | 'border', path: string, preserveAlpha: boolean) {
  const layer = ready?.[key]?.art?.[kind];
  if (!layer || layer.path !== path || layer.preserveAlpha !== preserveAlpha) return;
  try { return image(layer); }
  catch { return; }
}

type PlacedScene = { key: string; name: string; variantKey?: string; imgElement?: unknown; width: number; height: number; x?: number; y?: number };
type Layers = { background: boolean; mid: boolean; visual: boolean };

export function sceneTexturePeriod(key: string) {
  return packs.pixels?.texturePeriods?.[key];
}

export function preparedSceneArt(scene: PlacedScene, settings: {
  layers: Layers; layerOverrides: Record<string, Partial<Layers>>;
}) {
  const { key, name, width, height, variantKey } = scene;
  const art = ready?.[key]?.art;
  const flat = art?.flat ?? art?.stamp;
  if (!flat || scene.imgElement || flat.width !== width || flat.height !== height) return;
  const split = key.indexOf('/');
  if (split < 1 || name !== key.slice(split + 1) || (variantKey && variantKey !== 'biome=' + key.slice(0, split))) return;
  const custom = settings.layerOverrides[name] ?? settings.layerOverrides[key];
  const { background, mid, visual } = custom ? { ...settings.layers, ...custom } : settings.layers;
  if (!background || !mid || !visual) return;
  if (art?.flat) return art.flat;
  if (art?.stamp && scene.x !== undefined && scene.y !== undefined)
    return { stamp: art.stamp, background: art.background, width, height, x: scene.x, y: scene.y };
}

type PreparedArt = NonNullable<ReturnType<typeof preparedSceneArt>>;
let textureAtlas: Promise<typeof import('./terrain-material-atlas')> | undefined;
export async function openPreparedArt(record: PreparedArt) {
  try {
    if ('stamp' in record) {
      const { getMaterialAtlas, materialTexelRGBA } = await (textureAtlas ??= import('./terrain-material-atlas')
        .then(async module => { await module.initMaterialAtlas(); return module; })
        .catch(error => { textureAtlas = undefined; throw error; }));
      const atlas = getMaterialAtlas()!;
      const pixels = image(record.stamp), data = pixels.data;
      let backdrop: ReturnType<typeof decodeScenePixelRuns> | undefined;
      // Resolve the texture slots directly. No PNG or cache write per
      // catwalk, pillar or stair. The source template remains shared.
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] !== 1) continue;
        const color = materialTexelRGBA(atlas, data[i] | data[i + 1] << 8,
          record.x + i / 4 % record.width, record.y + Math.floor(i / 4 / record.width));
        if (color < 0) {
          // Holes in rusted steel reveal the wall painted behind the beam.
          if (record.background) {
            backdrop ??= decodeScenePixelRuns(record.background);
            data.set(backdrop.subarray(i, i + 4), i);
          } else data[i + 3] = 0;
          continue;
        }
        data[i] = color >>> 16 & 255; data[i + 1] = color >>> 8 & 255;
        data[i + 2] = color & 255; data[i + 3] = color >>> 24;
      }
      return { bitmap: await createImageBitmap(pixels), blob: null };
    }
    const type = record.format === 'webp' ? 'image/webp' : 'image/png';
    const blob = new Blob([record.bytes as Uint8Array<ArrayBuffer>], { type });
    const bitmap = await createImageBitmap(blob);
    if (bitmap.width === record.width && bitmap.height === record.height) return { bitmap, blob };
    bitmap.close();
  } catch { /* The ordinary scene painter is available on decode failure. */ }
}
