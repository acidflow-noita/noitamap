import contacts from './scene-contact-materials.json';

/** The painter only needs the first matching colour in the immutable biome
 * table. Importing the POI scanner here would load the entire loot generator,
 * including enemy tables, wand generation, chests and shops in art workers. */
type Callback = { color: number };
type Spawn = { sourceBiome: string; x: number; y: number; spawnFunctionIndex: number };
const byTable = new WeakMap<readonly Callback[], ReadonlyMap<number, number>>();

// These are material stencils, not display colors. Preserve a seed-selected
// fill token until the room's normal material substitutions have run.
const fluids = new Set(contacts.filter(c => c < 0).map(c => -c));
const solids = new Set(contacts.filter(c => c > 0));
const FILL = 0xf0bbee;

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
  const read = (i: number) => data[i + 3] ? data[i] << 16 | data[i + 1] << 8 | data[i + 2] : -1;
  const restore: number[] = [];
  // Queue isolated holes only. Applying them after the scan prevents a
  // repair from propagating into another marker, a bank or a second liquid.
  const submerged = (i: number, x: number, y: number, item = false) => {
    if (!x || x + 1 >= width || !y || y + 1 >= height) return;
    const left = read(i - 4);
    if ((!fluids.has(left) && left !== FILL) || functions.has(left) ||
        left !== read(i + 4) || left !== read(i - width * 4)) return;
    const below = read(i + width * 4);
    // spawn_items can sit directly on a solid floor under the liquid.
    if (left === below || (item && solids.has(below) && !functions.has(below))) restore.push(i);
  };
  for (let offset = 0, y = 0; y < height; y++) {
    for (let x = 0; x < width; x++, offset += 4) {
      if (!data[offset + 3]) {
        // Black stencil pixels are already transparent at this point.
        // Skip transparent runs and preserve authored gaps next to air.
        if (clear && x && x + 1 < width && data[offset - 1] && data[offset + 7] &&
            !(data[offset] | data[offset + 1] | data[offset + 2])) submerged(offset, x, y);
        continue;
      }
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
      } else {
        submerged(offset, x, y, color === 0x00ff00);
        data.fill(0, offset, offset + 4);
      }
    }
  }
  for (const i of restore) data.copyWithin(i, i - 4, i);
  return spawns;
}
