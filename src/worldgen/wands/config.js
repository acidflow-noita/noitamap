import { createWandTables } from './tables.js';

// The two ESM identities issued by the build keep probability totals independent.
export const { GUN_NAMES, GUN_PROBS, WAND_TYPES, PREMADE_WANDS, WAND_SHAPES } = createWandTables();
