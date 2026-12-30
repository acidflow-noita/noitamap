/** The painter only needs the first matching colour in the immutable biome
 * table. Importing the POI scanner here would load the entire loot generator,
 * including enemy tables, wand generation, chests and shops in art workers. */
type Callback = { color: number };
type Spawn = { sourceBiome: string; x: number; y: number; spawnFunctionIndex: number };
const byTable = new WeakMap<readonly Callback[], ReadonlyMap<number, number>>();

function indexed(table: readonly Callback[]) {
  let cached = byTable.get(table);
  if (!cached) {
    const index = new Map<number, number>();
    for (let i = 0; i < table.length; i++) {
      const { color } = table[i];
      if (!index.has(color)) index.set(color, i);
    }
    byTable.set(table, cached = index);
  }
  return cached;
}

export function scanSceneSpawns(image: { width: number; height: number; data: Uint8Array | Uint8ClampedArray } | null,
  sourceBiome: string, table: readonly Callback[] | undefined, clear: boolean): Spawn[] {
  const spawns: Spawn[] = [];
  if (!image || !table?.length) return spawns;
  const functions = indexed(table);
  const { width, height, data } = image;
  for (let offset = 0, y = 0; y < height; y++) {
    for (let x = 0; x < width; x++, offset += 4) {
      if (!data[offset + 3]) continue;
      const color = (data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2];
      if (color === 0 || color === 0xffffff) continue;
      const spawnFunctionIndex = functions.get(color);
      if (spawnFunctionIndex === undefined) continue;
      spawns.push({ sourceBiome, x, y, spawnFunctionIndex });
      if (!clear) continue;
      // In both Hiisi side caverns spawn_fish leaves the original solid
      // rock_hard_border cell in the water. Keep the Wang material so the
      // normal painter and material sampler agree, including on Daily.
      if (sourceBiome === 'snowcastle_cavern' && color === 0x03deaf) {
        data[offset] = 0x10;
        data[offset + 1] = 0x43;
        data[offset + 2] = 0x44;
      } else data.fill(0, offset, offset + 4);
    }
  }
  return spawns;
}
