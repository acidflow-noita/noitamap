import { withEyeMessages } from "./eye-messages";
import { reconcileTempleCrystals } from "./temple-crystals";
import { withTempleObjects } from "./temple-objects";
import { reconcileScaleStones } from "./scale-stones";
import type { GenerationResult } from "./telescope-adapter";
import { completeGenerationBossPOIs } from "./boss-pois";
import { normalizeScenePOIs } from "./scene-pois";
import { withOrbRoomBiome } from "./terrain-metadata";
import { CAPTURE_X_LIMIT } from "./world-coverage";

type WorldRecords = Pick<GenerationResult, "gameMode" | "worldSize" | "worldCenter" | "biomeData" | "poisByPW" | "pixelScenesByPW"> & Partial<Pick<GenerationResult, "isNGP" | "seed" | "parallelWorlds">>;

/** Repairs can add missing room bosses on live, cached and baked paths. Apply the
 * capture boundary afterwards so a reload cannot reintroduce an off-map POI. */
export function finalizeGeneration<T extends WorldRecords>(input: T): T {
  const repaired = reconcileScaleStones(reconcileTempleCrystals(normalizeScenePOIs(completeGenerationBossPOIs(input))));
  const result = withTempleObjects(withEyeMessages(repaired));
  if (!result.isNGP && result.gameMode !== "nightmare") return result;
  const poisByPW = { ...result.poisByPW };
  const pixelScenesByPW = { ...result.pixelScenesByPW };
  for (const [key, pois] of Object.entries(poisByPW)) {
    if (Math.abs(parseInt(key, 10)) >= 2)
      poisByPW[key] = pois.filter(p => p.x >= -CAPTURE_X_LIMIT && p.x < CAPTURE_X_LIMIT);
  }
  for (const [key, scenes] of Object.entries(pixelScenesByPW)) {
    let visible = Math.abs(parseInt(key, 10)) >= 2
      ? scenes.filter(s => s.x < CAPTURE_X_LIMIT && s.x + Math.max(1, s.width || 1) > -CAPTURE_X_LIMIT)
      : scenes;
    if (result.gameMode === "nightmare")
      visible = visible.filter(s => s.key !== "general/dragoncave" && s.name !== "dragoncave");
    pixelScenesByPW[key] = result.isNGP
      ? visible.map(scene => withOrbRoomBiome(scene, result.biomeData.pixels, result.worldSize, result.worldCenter))
      : visible;
  }
  return { ...result, poisByPW, pixelScenesByPW };
}
