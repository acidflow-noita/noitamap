/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
type Entry = { color: string; noise_biome_edges?: number; fat_biome_edges?: number; [name: string]: unknown };
export type BiomeFlags = ReadonlyMap<number, Entry>;

/** Keep the complete records for callers that need extra attributes.
 * The last record wins for repeated colors, independently in each fork. */
export function createBiomeFlags(json: string) {
  const BIOME_FLAGS = JSON.parse(json) as { biomes: Entry[] };
  const byColor = new Map<number, Entry>();
  for (const entry of BIOME_FLAGS.biomes) byColor.set(Number.parseInt(entry.color, 16) & 0xffffff, entry);

  function biomeEdgeNoiseFlag(color: number, name: string) {
    const entry = byColor.get(color & 0xffffff);
    if (!entry) return null;
    const value = Object.hasOwn(entry, name) ? entry[name] : undefined;
    if (value != null) return value;
    if (name === 'noise_biome_edges') return 1;
    if (name === 'fat_biome_edges') return 0;
    return undefined;
  }
  return { byColor, BIOME_FLAGS, biomeEdgeNoiseFlag };
}
