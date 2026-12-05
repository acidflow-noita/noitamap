import type { GenerationResult, PixelScene, POI } from './telescope-adapter';

/** The first material-aware bake also moved the two stones onto the pans. */
export const SCALE_STONES_VERSION = 1;
/** Includes inherited pickup and ending-reward materials. */
export const PHYSICS_SPRITES_VERSION = 2;

// scale.lua spawns the bodies at (64,109) and (255,108) in scale.png. They
// drop and settle on the pans. The native Regular capture puts their 40px
// sprite centers at (66,115) and (255,115) relative to that scene.
const STONES = [
  { item: 'sun_rock', name: 'Sunstone', x: 66, y: 115, legacyX: 13030 }, // #31d0b4
  { item: 'darksun_rock', name: 'Dark Sunstone', x: 255, y: 115, legacyX: 13090 }, // #add0b4
];

export function scaleStones(scenes: readonly Pick<PixelScene, 'key' | 'x' | 'y'>[]): POI[] {
  const scene = scenes.find(s => s.key === 'general/scale' || s.key === 'overworld/scale');
  if (!scene) return [];
  return STONES.map(stone => ({
    type: 'item', item: stone.item, name: stone.name, wiki: 'https://noita.wiki.gg/wiki/Celestial_Scale',
    x: scene.x + stone.x, y: scene.y + stone.y, biome: 'wandcave',
  }));
}

// Pixel-edge contours preserve the surrounding artwork when an old, burned-in
// sprite is clipped out of a DZI. Trace the left edge down and the right edge up.
function pixelOutline(left: number[], right: number[]) {
  const edge = (rows: number[]) => rows.flatMap((x, y) => [
    ...(x !== rows[y - 1] ? [{ x, y }] : []),
    ...(x !== rows[y + 1] ? [{ x, y: y + 1 }] : []),
  ]);
  return [...edge(left), ...edge(right).reverse()];
}

export function legacyScaleStoneOutlines() {
  const top = [17, 14, 11, 9, 8, 7, 6, 5, 4, 3, 3, 2, 2, 2, 1, 1, 1, 0, 0, 0];
  const rows = [...top, ...top.slice().reverse()];
  const outline = pixelOutline(rows, rows.map(x => 40 - x));
  return STONES.map(stone => outline.map(p => ({ x: stone.legacyX - 20 + p.x, y: 8 - 20 + p.y })));
}

// A commented-out image_file made the two statue pickups use goldnugget_12px.png.
export const legacyStatueNuggetOutline = pixelOutline(
  [6, 4, 2, 1, 0, 0, 0, 0, 1, 1, 2, 4],
  [9, 10, 11, 12, 12, 12, 12, 12, 11, 10, 9, 8],
);

type ScaleWorld = Pick<GenerationResult, 'poisByPW' | 'pixelScenesByPW'>;

export function reconcileScaleStones<T extends ScaleWorld>(world: T): T {
  const pois = world.poisByPW['0,0'];
  if (!pois?.length) return world;
  const expected = scaleStones(world.pixelScenesByPW?.['0,0'] ?? []);
  let updated = pois;
  for (const stone of STONES) {
    const index = pois.findIndex(p => p.type === 'item' && p.item === stone.item);
    if (index < 0) continue;
    const poi = pois[index];
    const { x, y } = expected.find(p => p.item === stone.item) ?? poi;
    if (poi.id && poi.x === x && poi.y === y) continue;
    if (updated === pois) updated = [...pois];
    // Coordinate-based links circulated before the scene anchors were fixed.
    const id = poi.id ?? `d-pw_0_0_item_${stone.legacyX}_8_${index}`;
    updated[index] = { ...poi, x, y, id };
  }
  return updated === pois ? world : { ...world, poisByPW: { ...world.poisByPW, '0,0': updated } };
}
