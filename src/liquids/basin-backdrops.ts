import type { SceneTileItem } from '../telescope/pixel-scene-tile-source';
import { type BasinPlacements, capturedBasin, EMPTY_BASIN } from './basin-placements';
import { basinArt } from './basin-art';
import { holyMountains } from './static-sources.json';
import sheet from './assets/basin-backdrops.webp?inline';

// Shared across reseeds. The small atlas is packed from Regular's own
// background, with transparency everywhere outside the authored aperture.
const { width, height, stripHeight, depths, offset, variants } = basinArt;
const chamber = 'excavationsite/cube_chamber';
let decoded: Promise<Map<string, ImageBitmap>> | undefined;

async function decode() {
  const image = new Image();
  image.src = sheet;
  await image.decode();
  if (image.naturalWidth !== width || image.naturalHeight !== basinArt.sheetHeight)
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
export async function basinBackdrops(placements: BasinPlacements, pixels: Uint32Array, worlds: readonly number[]) {
  const items: SceneTileItem[] = [];
  for (const room of placements.values()) {
    if (!room) continue;
    if (capturedBasin(room) !== EMPTY_BASIN) {
      const depth = (room.y - holyMountains.offsetY) / 512;
      items.push({ osdX: room.x + 73, osdY: room.y + 21, w: width, h: stripHeight, sceneKey: 'dry/' + depth });
    }
    // Even an empty basin owns one stationary ring at the dry spawn point.
    items.push({ osdX: room.x + basinArt.x, osdY: room.y + basinArt.y, w: width, h: height, sceneKey: room.key });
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
