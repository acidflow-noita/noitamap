/*! Adapted from noita-telescope, copyright (c) 2026 Lymm, MIT. See LICENSE.txt. */
import { ALL_SPELLS } from './spells.js';
import { displayNames, unlockSlots } from './groups';

// The two scanner modules have independent ESM identities and retain live
// bindings when a worker installs a transferred mask.
export const UNLOCKABLES: Record<string, string[]> = {};
export const UNLOCK_DISPLAY_NAMES = /* @__PURE__ */ displayNames();
for (const [key, slots] of Object.entries(unlockSlots))
  UNLOCKABLES[key] = slots.map(i => ALL_SPELLS[i].name);
export let unlockedSpells = new Array<boolean>(ALL_SPELLS.length).fill(true);
export function injectUnlocksData(mask: boolean[]) {
  unlockedSpells = mask;
}

const slots = new Map<string, number>();
function setGroup(spells: string[], enabled: boolean) {
  for (const spell of spells) {
    const slot = slots.get(spell);
    if (slot !== undefined) unlockedSpells[slot] = enabled;
  }
}

export function setUnlocks(keys: readonly string[]) {
  if (!slots.size) for (let i = 0; i < ALL_SPELLS.length; i++) {
    const name = ALL_SPELLS[i].name;
    if (!slots.has(name)) slots.set(name, i);
  }
  unlockedSpells.fill(true);
  for (const spells of Object.values(UNLOCKABLES)) setGroup(spells, false);
  for (const key of keys) if (Object.hasOwn(UNLOCKABLES, key)) setGroup(UNLOCKABLES[key], true);
  return unlockedSpells;
}
