import contacts from './scene-contact-materials.json';

/** The painter only needs the first matching colour in the immutable biome
 * table. Importing the POI scanner here would load the entire loot generator,
 * including enemy tables, wand generation, chests and shops in art workers. */
type Callback = { color: number };
type Spawn = { sourceBiome: string; x: number; y: number; spawnFunctionIndex: number };
const byTable = new WeakMap<readonly Callback[], ReadonlyMap<number, number>>();
const noCallbacks: readonly Callback[] = [];

// These retired callbacks still occur in vanilla stencils. They do not paint
// a material. The Sky and Hell reuse Crypt templates with different fill rules
// in roomMaterialPixels, so leave those inputs alone.
function retired(color: number) {
  return color === 0xffabab || color === 0xff40ab || color === 0x80c832 || color === 0x6b26a6;
}

// A missing entry leaves the stencil alone. Zero inherits the original
// terrain. FORCE_AIR cuts through it, revealing the room's backdrop.
const FORCE_AIR = 0x42;
const hourglassCells = new Map([[0x99ff2a, FORCE_AIR], [0x03deaf, 0x104344]]);
const friendCells = new Map([0x31d0b0, 0x9dd0b0, 0x9dd0c0, 0x9dd0d0, 0x80ff5a].map(c => [c, FORCE_AIR]));
const bedroomCells = new Map([[0xfec390, FORCE_AIR], [0xffa659, FORCE_AIR]]);
const shopCells = new Map([[0xbe704d, FORCE_AIR]]);
const essenceCells = new Map([[0x31d0b4, 0]]);
const alternatePitCells = new Map([[0x55ff8c, 0]]);
const tankCells = new Map([[0xee00ee, 0xdee1fa]]);

// Some stencils are catalogued under a different biome from the Lua script
// that places them. Resolve paint separately from callback/POI indices.
function markerMaterials(biome: string, name: string) {
  if (biome === 'snowcastle_cavern') return hourglassCells;
  if (biome === 'general') {
    if (name === 'cavern') return friendCells;
    if (name === 'the_end_shop') return shopCells;
    if (name === 'essenceroom' || name === 'essenceroom_submerged') return essenceCells;
  }
  if (biome === 'sandcave' && name === 'bedroom') return bedroomCells;
  if (biome === 'coalmine_alt' && name === 'coalpit02') return alternatePitCells;
  // Both dots inside the Liquid Cave container are glass_liquidcave in game.
  if (biome === 'liquidcave' && name === 'container_01') return tankCells;
}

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
  sourceBiome: string, table: readonly Callback[] | undefined, clear: boolean, name = ''): Spawn[] {
  const spawns: Spawn[] = [];
  const materials = clear ? markerMaterials(sourceBiome, name) : undefined;
  if (!image || (!table?.length && !materials)) return spawns;
  const functions = indexed(table ?? noCallbacks);
  const hourglass = sourceBiome === 'snowcastle_cavern';
  const vertical = sourceBiome === 'the_sky' || sourceBiome === 'the_end';
  const { width, height, data } = image;
  const read = (i: number) => data[i + 3] ? data[i] << 16 | data[i + 1] << 8 | data[i + 2] : -1;
  const restore: number[] = [];
  // Queue isolated holes only. Applying them after the scan prevents a
  // repair from propagating into another marker, a bank or a second liquid.
  const isolated = (i: number, x: number, y: number, item = false) => {
    if (!x || x + 1 >= width || !y || y + 1 >= height) return;
    const left = read(i - 4);
    // Both hourglass stencils also have isolated black pixels inside
    // carved air. In the settled world these cells contain no rock.
    if ((!fluids.has(left) && left !== FILL && !(hourglass && left === FORCE_AIR)) || functions.has(left) ||
        left !== read(i + 4) || left !== read(i - width * 4)) return;
    const below = read(i + width * 4);
    // spawn_items can sit directly on a solid floor under the liquid.
    if (left === below || (item && solids.has(below) && !functions.has(below))) restore.push(i);
  };
  for (let offset = 0, y = 0; y < height; y++) {
    for (let x = 0; x < width; x++, offset += 4) {
      if (!data[offset + 3]) {
        // Black stencil pixels are already transparent at this point.
        // Skip transparent runs and leave the room perimeter alone.
        if (clear && x && x + 1 < width && data[offset - 1] && data[offset + 7] &&
            !(data[offset] | data[offset + 1] | data[offset + 2])) isolated(offset, x, y);
        continue;
      }
      const color = (data[offset] << 16) | (data[offset + 1] << 8) | data[offset + 2];
      if (color === 0 || color === 0xffffff) continue;
      const spawnFunctionIndex = functions.get(color);
      if (spawnFunctionIndex !== undefined) spawns.push({ sourceBiome, x, y, spawnFunctionIndex });
      if (!clear) continue;
      const replacement = materials?.get(color);
      if (spawnFunctionIndex === undefined && replacement === undefined && (vertical || !retired(color))) continue;
      // In both hourglass chambers the fish cell is rock_hard_border. The
      // other callbacks and the unbound green dot are in carved air.
      const paint = replacement ?? (hourglass ? FORCE_AIR : 0);
      if (paint) {
        data[offset] = paint >>> 16;
        data[offset + 1] = paint >>> 8 & 255;
        data[offset + 2] = paint & 255;
      } else {
        isolated(offset, x, y, color === 0x00ff00);
        data.fill(0, offset, offset + 4);
      }
    }
  }
  for (const i of restore) data.copyWithin(i, i - 4, i);
  return spawns;
}
