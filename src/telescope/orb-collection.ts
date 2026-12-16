import type { GenerationResult } from './telescope-adapter';

export function applyOrbCollection(worlds: GenerationResult['poisByPW'], unlocks?: string[] | null, isDaily = false) {
  // Stamp orb POIs with collected flag based on current unlock state.
  //    Daily seed: NEVER mark as collected — always show orbs with spells inside,
  //    since players want to see where all the spells are.
  //    Non-daily: mark collected orbs as empty (spell already taken in a prior run).
  const ORB_UNLOCK_KEYS = [
    "sea_lava", "crumbling_earth", "tentacle", "nuke", "necromancy",
    "bomb_holy", "spiral_shot", "cloud_thunder", "firework",
    "exploding_deer", "material_cement",
  ];
  if (unlocks && !isDaily) {
    const unlockSet = new Set(unlocks);
    for (const pois of Object.values(worlds)) {
      let orbCounter = 0;
      for (const poi of pois) {
        if (poi.type === "item" && poi.item === "orb") {
          // Assign orbIndex if missing (e.g. from old cached data)
          if ((poi as any).orbIndex == null) (poi as any).orbIndex = orbCounter;
          const idx = (poi as any).orbIndex;
          const key = typeof idx === "number" ? ORB_UNLOCK_KEYS[idx] : (poi as any).unlockKey;
          (poi as any).collected = key ? unlockSet.has(key) : false;
          orbCounter++;
        }
      }
    }
  }
}
