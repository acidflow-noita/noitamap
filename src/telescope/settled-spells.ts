import type { POI } from './telescope-adapter';

// Distance to the first solid cell under each green spawn pixel in
// hourglass_chamber.png, keyed by X relative to the generated room.
// Inventory order can change when individual spells are filtered.
const eyeFloor = new Map([
  [-142, 15], [-121, 18], [-99, 16], [-76, 14],
  [92, 18], [115, 20], [137, 21], [158, 18],
]);

// The two rows in spliced/tree.png have uneven wood ledges. Measure
// each first solid cell from the Kantele room's center.
const treeFloor = [[-3, -2, -2, -4, -2], [25, 29, 30, 30, 25]];

function roomFloor(room: POI, card: POI): number | undefined {
  if (room.type === 'eye_room') {
    const distance = eyeFloor.get(card.x - room.x);
    return distance === undefined ? undefined : card.y + distance;
  }
  if (room.type !== 'shop') return;
  const dy = card.y - room.y;
  switch (room.biome) {
    case 'mountain_tree': {
      const column = (card.x - room.x + 35) / 20;
      const ledge = treeFloor[(dy + 24) / 20]?.[column];
      if (ledge !== undefined) return room.y + ledge;
      return;
    }
    case 'ocarina':
      if (dy === -66) return card.y + 12;
      if (dy === -18) return card.y + 20;
      return;
    // Both side caverns have a wooden ledge. The other shop masks use
    // a brick shelf six pixels below their spawn row.
    case 'snowcastle_cavern': return card.y + 8;
    case 'coalmine': case 'excavationsite': case 'snowcave': case 'vault': case 'crypt':
    case 'the_sky': case 'the_end': return card.y + 6;
  }
}

/** The cloud's single card is a standalone item. The first platform in
 * rainbow_cloud.png is at (58,44), directly under the marker at (58,0). */
export function settledLooseSpell(card: POI): POI {
  if ((card.biome === 'the_sky' || card.biome === 'the_end') &&
    (card.y < -7168 || card.y >= 17408) && Number.isInteger(card.x) && Number.isInteger(card.y))
    return { ...card, spellSpawnY: card.y };
  return card.biome === 'lake' && card.spell === 'RAINBOW_TRAIL'
    ? { ...card, y: card.y + 43 } : card;
}

/** Move the card anchor one pixel above its support, without changing
 * the spell roll, inventory or shared ID. Never drop container loot. */
export function settledRoomSpell(room: POI, card: POI): POI {
  if (card.item !== 'spell' || !Number.isFinite(card.x) || !Number.isFinite(card.y)) return card;
  const floor = roomFloor(room, card);
  return floor === undefined ? card : { ...card, y: floor - 1 };
}
