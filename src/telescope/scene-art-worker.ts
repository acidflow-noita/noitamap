import './worker-dom';
import { renderEntranceTile, MINE_ENTRANCE_SUFFIX, primeEntrancePainter } from './mines-entrance';
import { restoreTileLayer } from './tile-layer-cache';
import type { TileLayer } from './telescope-adapter';
import { installTelescopeShim } from './telescope-dom-shim';
import { installFetchInterceptor } from './telescope-data-bridge';
import { prepareScenePixelInputs } from './prepared-scene-pixels';
import { installPreparedScenes } from './prepared-scenes';
import { bindSceneInputs, ensurePixelSceneData, getAllPixelSceneKeys } from './scene-inputs';
import { biomeShopVisualPath, isSkyOrHellRoom } from './terrain-metadata';
import { compositeSceneBitmap, getScenePngIndex } from './scene-art';
import type { ArtRequest } from './scene-art-client';
import { prepareWorldKernel } from './world-kernel';

async function initialize() {
  installTelescopeShim({ clearSpawnPixels: true, recolorMaterials: true, enableEdgeNoise: true, fixHolyMountainEdgeNoise: true });
  installFetchInterceptor(true);
  const [scenes, potions, settings, paths] = await Promise.all([
    import('noita-telescope-full-pixels/pixel_scene_generation.js'),
    import('noita-telescope-full-pixels/potion_config.js'),
    import('noita-telescope-full-pixels/settings.js'),
    getScenePngIndex(), prepareScenePixelInputs(true),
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
self.onmessage = async ({ data }: MessageEvent<ArtRequest | { prepare: true }>) => {
  if ('prepare' in data) {
    void prepareWorldKernel();
    void inputs.then(() => Promise.allSettled([
      primeEntrancePainter(),
      // These two fixed textures back every Regular layout. Keep the
      // original masked painter and resolve placements only after Generate.
      import('./watercave-scene').then(api => api.loadWaterCaveBackground()),
      import('./terrain-backgrounds').then(api => api.loadTerrainBackgrounds(['friend_1'])),
      ...getAllPixelSceneKeys().filter(biomeShopVisualPath).map(key => ensurePixelSceneData(key)),
    ])).catch(() => {});
    return;
  }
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
      self.postMessage({ id, result: { bitmap, width, height, kind, blob: null }, encoding: true }, { transfer: [bitmap] });
      published = true;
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
