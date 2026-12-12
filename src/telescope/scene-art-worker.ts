import './worker-dom';
import { installTelescopeShim } from './telescope-dom-shim';
import { installFetchInterceptor } from './telescope-data-bridge';
import { prepareScenePixelInputs } from './prepared-scene-pixels';
import { installPreparedScenes } from './prepared-scenes';
import { bindSceneInputs } from './scene-inputs';
import { compositeSceneBitmap, getScenePngIndex } from './scene-art';
import type { ArtRequest } from './scene-art-client';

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
self.onmessage = async ({ data }: MessageEvent<ArtRequest>) => {
  try {
    const index = await inputs;
    const { scene, seed, id } = data;
    const result = await compositeSceneBitmap(scene.key, { ...scene, imgElement: null }, index, seed, undefined, data);
    self.postMessage({ id, result }, { transfer: result ? [result.bitmap] : [] });
  } catch (error) {
    self.postMessage({ id: data.id, error: String(error) });
  }
};
