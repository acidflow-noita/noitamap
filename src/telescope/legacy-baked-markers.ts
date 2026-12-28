import Flatbush from 'flatbush';
import type { MarkerIndex } from './poi-spatial-index';
import { getMimicEntityId, MIMIC_SPRITES_VERSION } from './poi-mimics';
import { PHYSICS_SPRITES_VERSION, SCALE_STONES_VERSION } from './scale-stones';
import { oldBossCrop } from './legacy-boss-crops';
import { WAND_POSITION_VERSION } from './wand-position';
import { PACIFIST_CHEST_VERSION, TEMPLE_FIXTURE_VERSION } from './temple-objects';

const firstPhysicsSprites = new Set(['enemy:physics_sun_rock', 'enemy:physics_darksun_rock',
  ...['goldnugget', 'goldnugget_10', 'goldnugget_50', 'goldnugget_200', 'goldnugget_1000']
    .flatMap(id => ['item:' + id, 'enemy:' + id])]);

/** Old bakes omitted some mimics and drew the RGB normal maps of physics
 * pickups. Later bakes also include the idols and ending rewards. */
export function legacyBakedMarkerData(data: MarkerIndex, mimicVersions?: Record<number, number>,
  physicsVersions?: Record<number, number>, creatureVersions?: Record<number, number>,
  settledCards?: readonly number[], wandVersions?: Record<number, number>,
  templeVersions?: Record<number, number>): MarkerIndex | null {
  // Modern bakes need no repair layer. Check the compact world references
  // and sprite dictionary before materializing every interactive marker.
  const table = data.table;
  if (table && settledCards && mimicVersions && physicsVersions && creatureVersions && wandVersions && templeVersions) {
    const worlds = new Set<number>();
    for (let i = 0; i < table.references.length; i += 6) worlds.add(table.references[i]);
    let creature = 1;
    for (const sprite of table.sprites) {
      const frame = data.atlas[Array.isArray(sprite) ? sprite[0] : sprite];
      if (frame?.multipart) creature = Math.max(creature, frame.multipartVersion ?? 1);
    }
    const current = (v: number, required: number) => Number.isSafeInteger(v) && v >= required;
    if ([...worlds].every(pw => settledCards.includes(pw) &&
        current(mimicVersions[pw], MIMIC_SPRITES_VERSION) && current(creatureVersions[pw], creature) &&
        current(physicsVersions[pw], Math.max(SCALE_STONES_VERSION, PHYSICS_SPRITES_VERSION)) &&
        current(wandVersions[pw], WAND_POSITION_VERSION) &&
        current(templeVersions[pw], Math.max(PACIFIST_CHEST_VERSION, TEMPLE_FIXTURE_VERSION)))) return null;
  }
  const rewards = new Set<string>();
  const source = data.items;
  let items = source.filter(item => {
    const { poi, pw, spriteKey } = item;
    if (poi.type === 'pacifist_chest') return (templeVersions?.[pw] ?? 0) < PACIFIST_CHEST_VERSION;
    if (poi.templeObject) return (templeVersions?.[pw] ?? 0) < TEMPLE_FIXTURE_VERSION;
    if (poi.templeSpellSpawn) return !settledCards?.includes(pw);
    // The captured Holy Mountain sits behind a transparent decoration
    // layer. World pedestal wands instead share the terrain's raster.
    if (poi.wandPositionSource === 'shop') {
      const version = wandVersions?.[pw];
      return !Number.isSafeInteger(version) || version! < WAND_POSITION_VERSION;
    }
    // The projector writes a boss before its drops. Keep those drops above
    // a repaired tail or pedestal, as they would be in a new bake.
    if (poi.id && rewards.has(poi.id)) return true;
    const root = Array.isArray(spriteKey) ? spriteKey[0] : spriteKey;
    const frame = data.atlas[root];
    if (frame?.multipart) {
      const revision = creatureVersions?.[pw];
      if (Number.isSafeInteger(revision) && revision! >= (frame.multipartVersion ?? 1)) return false;
      // Mestari's drops are clear of the replacement and overlap the
      // room's book. Keep that part of the baked image intact.
      if (root === 'enemy:boss_wizard') return true;
      for (const child of poi.items ?? []) if (child.id) rewards.add(child.id);
      return true;
    }
    const required = firstPhysicsSprites.has(root) ? SCALE_STONES_VERSION
      : data.atlas[root]?.physics ? PHYSICS_SPRITES_VERSION : 0;
    if (required) {
      const version = physicsVersions?.[pw];
      return !Number.isSafeInteger(version) || version! < required;
    }
    if (Number.isSafeInteger(mimicVersions?.[pw]) && mimicVersions![pw] >= MIMIC_SPRITES_VERSION) return false;
    if (poi.type === 'item') return ['mimic', 'chest_leggy', 'refresh_mimic'].includes(String(poi.item));
    // The corresponding illusion entity keys were also absent in the old atlas.
    if (poi.type === 'entity') return ['dark_alchemist', 'shaman_wind'].includes(getMimicEntityId(poi) ?? '');
    return false;
  });
  if (!items.length) return null;
  // The baked boss and nearby entities share a raster. Cutting out the old
  // body also removes their pixels. Restore intersecting markers once, in
  // original paint order, without changing the interactive index or POI IDs.
  if (items.length < source.length) {
    const restore = new Set(items);
    for (const boss of items) {
      const crop = oldBossCrop(boss);
      if (!crop) continue;
      const x = crop.x - data.originX, y = crop.y - data.originY;
      for (const i of data.index.search(x - crop.w / 2, y - crop.h / 2, x + crop.w / 2, y + crop.h / 2)) {
        const item = source[i];
        if (item.spriteKey && item.pw === boss.pw) restore.add(item);
      }
    }
    if (restore.size > items.length) items = source.filter(item => restore.has(item));
  }
  // Repair tiles are rasterized before OSD places them over the baked
  // pixels. A fractional index origin would shift the entire repair by up
  // to half a world pixel. Snap only this layer, keeping the click index.
  const originX = Math.floor(data.originX), originY = Math.floor(data.originY);
  const bboxWidth = Math.ceil(data.originX + data.bboxWidth) - originX;
  const bboxHeight = Math.ceil(data.originY + data.bboxHeight) - originY;
  const index = new Flatbush(items.length);
  for (const item of items) {
    const frame = data.atlas[Array.isArray(item.spriteKey) ? item.spriteKey[0] : item.spriteKey];
    const x = item.osdX - (frame?.ox ?? item.w / 2) - originX;
    const y = item.osdY - (frame?.oy ?? item.h / 2) - originY;
    index.add(x, y, x + item.w, y + item.h);
  }
  index.finish();
  return { ...data, table: undefined, items, index, originX, originY, bboxWidth, bboxHeight };
}
