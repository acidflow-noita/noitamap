import type { ProjectedSpawns } from "./spawn-projection";
import { lowerPlaneSpawnInputs } from "./terrain-elevator";
import type { POI, PixelScene } from "./telescope-adapter";

type Calendar = ReturnType<typeof import('../worldgen/generation-settings').getDateAndTime>;
type World = {
  calendar?: Calendar;
  biomeData: any; tileSpawns: any[] | ProjectedSpawns; seed: number; ngPlus: number; pw: number; gameMode: string;
  perks: Record<string, unknown>; skipCosmeticScenes: boolean; dailySeed: boolean; elevatorColumns: number[];
};
type Scanner = {
  updateSettings: (input: Record<string, unknown>, calendar: Calendar) => void;
  scanSpawnFunctions: (...args: any[]) => any; getSpecialPoIs: (...args: any[]) => POI[];
  addStaticPixelScenes: (...args: any[]) => any;
};

/** Scan the surface, sky and hell in RNG order for this horizontal world. */
export async function scanWorldSpawns(
  { biomeData, tileSpawns, seed, ngPlus, pw, gameMode, perks, skipCosmeticScenes, dailySeed, elevatorColumns, calendar }: World,
  { scanSpawnFunctions, getSpecialPoIs, addStaticPixelScenes, updateSettings }: Scanner, checkpoint?: () => Promise<void>,
) {
  // A local fallback shares settings with the renderer. Its first draw can
  // refresh the clock during layout or a yield between vertical planes.
  // Workers already own isolated settings and omit the local calendar here.
  if (calendar) updateSettings({}, calendar);
  const scanResults = scanSpawnFunctions(biomeData, tileSpawns, seed, ngPlus, pw, 0, skipCosmeticScenes, perks, gameMode);
  const specialPOIs = getSpecialPoIs(biomeData, seed, ngPlus, pw, 0, perks, gameMode);
  const staticResults = addStaticPixelScenes(seed, ngPlus, pw, 0, biomeData, false, perks, dailySeed, gameMode);

  const combinedPois: POI[] = scanResults.generatedSpawns.concat(specialPOIs);
  let pixelScenes: PixelScene[] = scanResults.finalPixelScenes;

  if (staticResults && staticResults.pois) {
    combinedPois.push(...staticResults.pois);
  }
  if (staticResults && staticResults.pixelScenes) {
    pixelScenes = pixelScenes.concat(staticResults.pixelScenes);
  }

  const surfaceSceneCount = pixelScenes.length;

  const verticalPois: POI[] = [];
  for (const pvt of [-1, 1]) {
    await checkpoint?.();
    if (calendar) updateSettings({}, calendar);
    const vtSpecial = getSpecialPoIs(biomeData, seed, ngPlus, pw, pvt, perks, gameMode);
    if (vtSpecial && vtSpecial.length > 0) {
      verticalPois.push(...vtSpecial);
    }

    const width = biomeData.pixels.length / 48;
    // The native projection has already removed the lower elevator's
    // interior cells. Keep the original gate for ordinary JS arrays.
    const vtSources = pvt === 1 && Array.isArray(tileSpawns)
      ? lowerPlaneSpawnInputs(tileSpawns, elevatorColumns, width, pw, ngPlus > 0 || gameMode === "nightmare")
      : tileSpawns;
    const vtScan = scanSpawnFunctions(biomeData, vtSources, seed, ngPlus, pw, pvt, skipCosmeticScenes, perks, gameMode);
    if (vtScan.generatedSpawns && vtScan.generatedSpawns.length > 0) {
      verticalPois.push(...vtScan.generatedSpawns);
    }
    if (vtScan.finalPixelScenes && vtScan.finalPixelScenes.length > 0) {
      pixelScenes = pixelScenes.concat(vtScan.finalPixelScenes);
    }

    const vtResults = addStaticPixelScenes(seed, ngPlus, pw, pvt, biomeData, false, perks, dailySeed, gameMode);
    if (vtResults && vtResults.pois) {
      verticalPois.push(...vtResults.pois);
    }
    if (vtResults && vtResults.pixelScenes) {
      pixelScenes = pixelScenes.concat(vtResults.pixelScenes);
    }
  }
  if (verticalPois.length > 0) {
    combinedPois.push(...verticalPois);
  }

  await checkpoint?.();
  return { pois: combinedPois, pixelScenes, surfaceSceneCount };
}
