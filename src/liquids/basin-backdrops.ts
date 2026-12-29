import type { SceneTileItem } from '../telescope/pixel-scene-tile-source';
import type { TerrainScene } from '../telescope/terrain-scenes';
import { basinPlacements, capturedBasin, EMPTY_BASIN } from './basin-placements';
import { holyMountains } from './static-sources.json';
import sheet from './assets/basin-backdrops.webp?inline';

// Shared across reseeds. The small atlas is packed from Regular's own
// background, with transparency everywhere outside the authored aperture.
const variants = ['', '_blood', '_oil', '_radioactive', '_lava', '_water'];
const width = 367, height = 95, stripHeight = 19;
const depths = holyMountains.depthChunks.filter(depth => depth * 512 <= 12000);
const offset = stripHeight * depths.length;
const chamber = 'excavationsite/cube_chamber';
let decoded: Promise<Map<string, ImageBitmap>> | undefined;

async function decode() {
  const image = new Image();
  image.src = sheet;
  await image.decode();
  if (image.naturalWidth !== width || image.naturalHeight !== offset + height * variants.length + 1)
    throw new Error('Unexpected basin sheet dimensions');
  const bitmaps = new Map<string, ImageBitmap>();
  await Promise.all([
    ...depths.map(async (depth, i) => bitmaps.set('dry/' + depth,
      await createImageBitmap(image, 0, i * stripHeight, width, stripHeight))),
    ...variants.map(async (suffix, i) => bitmaps.set(EMPTY_BASIN + suffix,
      await createImageBitmap(image, 0, offset + i * height, width, height))),
  ]);
  bitmaps.set(chamber, await createImageBitmap(image, 0, offset + variants.length * height, 2, 1));
  return bitmaps;
}

export function prewarmBasinArt() {
  return decoded ??= decode().catch(error => { decoded = undefined; throw error; });
}

/** One plan drives the underlay and the material query. Attach before
 * terrain so spills, snow, and other generated details always win. */
export async function basinBackdrops(rooms: readonly TerrainScene[], pixels: Uint32Array, worlds: readonly number[]) {
  const placements = basinPlacements(rooms);
  const items: SceneTileItem[] = [];
  for (const room of placements.values()) {
    if (!room) continue;
    if (capturedBasin(room) !== EMPTY_BASIN) {
      const depth = (room.y - holyMountains.offsetY) / 512;
      items.push({ osdX: room.x + 73, osdY: room.y + 21, w: width, h: stripHeight, sceneKey: 'dry/' + depth });
    } else if (room.key === EMPTY_BASIN) continue;
    items.push({ osdX: room.x + 73, osdY: room.y + 25, w: width, h: height, sceneKey: room.key });
  }
  // Cube chamber's submerged skull marker leaves a two-texel remnant in
  // the capture. Anchor its clean sample to the biome, across every PW.
  if (pixels.length === 70 * 48) for (let p = 0; p < pixels.length; p++) {
    if ((pixels[p] & 0xffffff) !== 0x24888a) continue;
    for (const pw of worlds) items.push({ osdX: (p % 70 - 35 + pw * 70) * 512 + 193,
      osdY: (Math.floor(p / 70) - 14) * 512 + 355, w: 2, h: 1, sceneKey: chamber });
  }
  if (!items.length) return;
  const bitmaps = await prewarmBasinArt();
  if (!items.every(item => bitmaps.has(item.sceneKey))) return;
  return { items, bitmaps, placements };
}
