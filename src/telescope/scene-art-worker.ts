import { renderEntranceTile, MINE_ENTRANCE_SUFFIX, primeEntrancePainter } from './mines-entrance';
import { restoreTileLayer } from './tile-layer-cache';
import type { TileLayer } from './telescope-adapter';
import { prepareScenePixelInputs } from './prepared-scene-pixels';
import { installPreparedScenes } from './prepared-scenes';
import { bindSceneInputs, ensurePixelSceneData, getAllPixelSceneKeys } from './scene-inputs';
import { biomeShopVisualPath, isSkyOrHellRoom } from './terrain-metadata';
import { compositeSceneBitmap, getScenePngIndex } from './scene-art';
import type { ArtRequest } from './scene-art-client';
import { receiveWorldKernel, prepareWorldKernel } from './world-kernel';

let receivePixels: ((blob?: Blob) => void) | undefined;
let pixelDeadline: ReturnType<typeof setTimeout> | undefined;
function deliverPixels(blob?: Blob) {
  clearTimeout(pixelDeadline);
  receivePixels?.(blob);
  receivePixels = undefined;
}

async function initialize() {
  const source = new Promise<Blob | undefined>(resolve => { receivePixels = resolve; });
  try { self.postMessage({ requestScenePixels: true }); }
  catch { deliverPixels(); }
  const [scenes, potions, settings, paths] = await Promise.all([
    import('../worldgen/full-scene-data'),
    import('noita-telescope-full-pixels/potion_config.js'),
    import('noita-telescope-full-pixels/settings.js'),
    getScenePngIndex(), prepareScenePixelInputs(true, source),
  ]);
  settings.updateSettings({ clearSpawnPixels: true, recolorMaterials: true,
    enableEdgeNoise: true, fixHolyMountainEdgeNoise: true, skipCosmeticScenes: false,
    enableStaticPixelScenes: 'all', excludeTaikasauva: false, excludeEdgeCases: false, showEnemies: true });
  await installPreparedScenes(scenes, true, true);
  bindSceneInputs(scenes, potions, true);
  return paths;
}

// Each request owns its layer settings across asynchronous PNG decodes. Only catalogue
// data survives a seed change. The owner retains the position-aware cache key.
const inputs = initialize();
void inputs.catch(() => {}); // A worker may be created before its first job.
type StampPlans = import('./mountain-stamp-materials').MountainStampPlans;
let plans: StampPlans | undefined;
let entranceWorld: { id: number; worldSize: number; biomeData: { pixels: Uint32Array }; tileLayers: TileLayer[]; plans?: StampPlans } | undefined;

// Firefox can synchronously wait on the page in both getImageData and
// convertToBlob. Hold only a bounded set of small, already painted canvases.
let encoding: Promise<void> | undefined, release: (() => void) | undefined;
let heldPixels = 0, heldCount = 0;
function afterPaints(pixels: number) {
  if (!(pixels > 0 && heldPixels + pixels <= 1024 * 1024) || heldCount >= 16) return;
  heldPixels += pixels;
  heldCount++;
  return encoding ??= new Promise<void>(resolve => {
    const timeout = setTimeout(() => release?.(), 500);
    release = () => {
      clearTimeout(timeout);
      heldPixels = heldCount = 0;
      encoding = release = undefined;
      resolve();
    };
  });
}

self.onmessage = async ({ data }: MessageEvent<ArtRequest | { prepare: 'all' | 'rooms' } | { encode: true } | { scenePixels: Blob | undefined }>) => {
  if (receiveWorldKernel(data)) return;
  if ('scenePixels' in data) { deliverPixels(data.scenePixels); return; }
  if ('encode' in data) { release?.(); return; }
  if ('prepare' in data) {
    void prepareWorldKernel();
    // On a cold opening the page is already fetching the large entrance
    // textures. Starting them again in each worker races that first read.
    if (data.prepare === 'rooms') {
      // One shelf uses the same archive lookup and page as the other
      // biome shops. Keep its PNG decoder off the critical path too.
      void Promise.allSettled([
        import('./scene-material-edges'), import('../worldgen/png-reader'),
        import('./telescope-assets').then(api =>
          api.readTelescopeAsset('../data/pixel_scenes/coalmine/shop_visual.png')),
      ]);
    } else void primeEntrancePainter().catch(() => {});
    // The cave textures are fixed. Only the masks need the catalogue.
    void Promise.allSettled([
      import('./watercave-scene').then(api => api.loadWaterCaveBackground()),
      import('./terrain-backgrounds').then(api => api.loadTerrainBackgrounds(['friend_1'])),
    ]);
    void inputs.then(() => Promise.allSettled(
      getAllPixelSceneKeys().filter(biomeShopVisualPath).map(key => ensurePixelSceneData(key)),
    )).catch(() => {});
    return;
  }
  // Start the watchdog only on actual demand. A missing hand-off can use
  // the original URL before the pool's ten-second job deadline.
  if (receivePixels && !pixelDeadline) pixelDeadline = setTimeout(deliverPixels, 5000);
  let published = false;
  try {
    const { scene, seed, id, entrance } = data;
    // The windowed Wang sampler can use the same native region kernel as
    // terrain generation. An unavailable module leaves the JS path intact.
    if ((data.stream && entrance) || isSkyOrHellRoom(scene.key)) void prepareWorldKernel();
    if (entrance?.input) {
      const { id, size, pixels, layers } = entrance.input;
      entranceWorld = { id, worldSize: size, biomeData: { pixels },
        tileLayers: layers.map(restoreTileLayer) as unknown as TileLayer[] };
    }
    // Keep the request's layout across the asynchronous asset waits.
    const world = entranceWorld;
    const index = await inputs;
    if (entrance && world?.id !== entrance.id) throw new Error('Missing entrance layout');
    if (entrance && world && data.stream && !world.plans) {
      const { MountainStampPlans } = await import('./mountain-stamp-materials');
      world.plans = plans ??= new MountainStampPlans();
    }
    const publish: import('./scene-bitmap-storage').PublishBitmap | undefined = data.stream ? (bitmap, width, height, kind) => {
      const pause = entrance || data.imageOnly ? undefined : afterPaints(width * height);
      self.postMessage({ id, result: { bitmap, width, height, kind, blob: null }, encoding: true, deferred: !!pause }, { transfer: [bitmap] });
      published = true;
      return pause;
    } : undefined;
    const result = entrance
      ? await renderEntranceTile({ ...scene, imgElement: new Uint8Array(), entranceParts: entrance.parts }, part => ({
        ...data.layers, ...data.layerOverrides[part.key.slice(0, -MINE_ENTRANCE_SUFFIX.length)],
      }), world!, undefined, undefined, publish)
      : await compositeSceneBitmap(scene.key, { ...scene, imgElement: null }, index, seed, undefined, data, publish);
    if (published) self.postMessage({ id, encoded: true, blob: result?.blob, width: result?.width, height: result?.height });
    else self.postMessage({ id, result }, { transfer: result ? [result.bitmap] : [] });
  } catch (error) {
    if (published) self.postMessage({ id: data.id, encoded: true });
    else self.postMessage({ id: data.id, error: String(error) });
  }
};
