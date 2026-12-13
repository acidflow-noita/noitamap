import type { PixelScene, POI } from "./telescope-adapter";

// Old spawn_potions callbacks could choose any of these pickups. The value
// is the distance above the source marker in each fork's potion_generation.
const pickupOffsets: Record<string, number> = {
  potion: 2, pouch: 2, egg_purple: 2, egg_slime: 2, egg_monster: 2, kiuaskivi: 2,
  ukkoskivi: 2, broken_wand: 2, greed_orb: 2, shiny_orb: 2, mimic_potion: 0,
  greed_die: 12, chaos_die: 12, runestone_light: 10, runestone_fire: 10,
  runestone_magma: 10, runestone_weight: 10, runestone_emptiness: 10,
  runestone_edges: 10, runestone_metal: 10,
};

/** Repair old bakes only where the original callback can be identified.
 * winter.lua disables potions and has no shop loader. Other pickups such
 * as hearts, treasure and music machines still belong in the Chasm. */
export function repairSnowyChasmItems(pois: POI[], scenes: Pick<PixelScene, "key" | "x" | "y">[]): POI[] {
  function stale(poi: POI) {
    if (poi.type !== "item" || poi.biome !== "winter_caves" || typeof poi.originalBiome !== "string" ||
        !poi.originalBiome || poi.originalBiome === poi.biome || !Number.isFinite(poi.x) ||
        poi.originalX !== poi.x || !Number.isFinite(poi.originalY)) return false;
    // The fallback shop path emitted one spell at the script marker.
    if (poi.item === "spell") return poi.originalY === poi.y && typeof poi.spell === "string";
    if (!poi.item || poi.originalY - poi.y !== pickupOffsets[poi.item]) return false;
    // The potion must also match the 0xbca0f0 marker in a placed altar PNG.
    return scenes.some(scene =>
      (scene.key === "general/potion_altar" && scene.x + 10 === poi.x && scene.y + 11 === poi.originalY) ||
      (scene.key === "general/potion_altar_vault" && scene.x + 9 === poi.x && scene.y + 6 === poi.originalY));
  }
  const first = pois.findIndex(stale);
  if (first < 0) return pois;
  const kept = pois.slice(0, first);
  for (let i = first + 1; i < pois.length; i++) if (!stale(pois[i])) kept.push(pois[i]);
  return kept;
}
