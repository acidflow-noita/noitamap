/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import type { POI } from '../telescope/telescope-adapter';
import { getWorldCenter, getWorldSize } from './biome-layout';

export { getWorldSize, getWorldCenter };
export { getDateAndTime } from './generation-settings';

export const PLANE_STRIDE = 24570;

// Five chunks span 256 tiles. The two-pixel remainder after each 51-tile
// chunk moves the first column in short worlds and the first row in all.
export function tileToWorldCoordinates(chunkX: number, chunkY: number, tileX: number, tileY: number,
  pw = 0, plane = 0, ng = false, mode = 'normal') {
  const short = ng || mode === 'nightmare';
  const x = chunkX - getWorldCenter(ng, mode), y = chunkY - 14;
  const phaseX = ((x % 5) + 5) % 5, phaseY = ((y % 5) + 5) % 5;
  const originX = Math.floor(x / 5) * 2560 + phaseX * 510;
  const originY = Math.floor(y / 5) * 2560 + phaseY * 510;
  return {
    x: originX - 5 + tileX * 10 + (short ? phaseX >= 3 ? 6 : -4 : 0) + pw * (short ? 32760 : 35840),
    y: originY + (phaseY > 0 ? -3 : -13) + tileY * 10 + plane * PLANE_STRIDE,
  };
}

export function getWorldStride(ng: boolean, mode = 'normal') {
  return ng || mode === 'nightmare' ? 32760 : 35840;
}

export function getPWLimit(ng: boolean, mode = 'normal') {
  return ng || mode === 'nightmare' ? 512 : 468;
}

export function getPWIndices(x: number, y: number, pw = 0, plane = 0, ng = false, mode = 'normal') {
  const width = getWorldSize(ng, mode) * 512;
  return [Math.floor((x + pw * width) / width), Math.floor((y + plane * 24576) / 24576)];
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

// Negative halves use Math.round in both editions. Only positive .5 ties
// take the alternate path, including far-world chest seed rounding.
export function roundHalfOfEven(value: number) {
  if (value % 1 !== 0.5) return Math.round(value);
  const floor = Math.floor(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

export function roundRNGPos(value: number) {
  const size = Math.abs(value);
  if (size < 1e6 || size >= 1e8) return value;
  const scale = size < 1e7 ? 10 : 100;
  return roundHalfOfEven(value / scale) * scale;
}

export function shuffleTable<T>(items: T[], random: { Random(low: number, high: number): number }) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = random.Random(0, i), swap = items[i];
    items[i] = items[j];
    items[j] = swap;
  }
}

const wandFields = ['always_casts', 'wand_type', 'actions_per_round', 'fire_rate_wait', 'reload_time', 'mana_max',
  'mana_charge_speed', 'deck_capacity', 'spread_degrees', 'speed_multiplier', 'shuffle_deck_when_empty', 'sprite'];

export function isDuplicateObject(a: POI, b: POI) {
  if (a.type !== b.type) return false;
  if (a.type === 'wand') {
    if (!a.cards || !b.cards || a.cards.length !== b.cards.length) return false;
    for (let i = 0; i < a.cards.length; i++) if (a.cards[i] !== b.cards[i]) return false;
    // Non-numeric fields deliberately have no numeric distance.
    for (const key of wandFields) if (Math.abs(a[key] - b[key]) > 0.01) return false;
    return true;
  }
  if (!a.item || a.item !== b.item) return false;
  if (a.item === 'spell') return a.spell === b.spell;
  if (a.item === 'potion' || a.item === 'pouch' || a.item === 'jar') return a.material === b.material;
  return true;
}
