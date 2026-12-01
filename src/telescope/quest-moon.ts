/** A full-pixel bake with this version leaves both quest sites clear for their current foreground. */
export const MOON_LAYER_VERSION = 1;

export function questMoonEffect(key?: string): 'sun' | 'dark_sun' | undefined {
  // The engine reports these spliced assets under general/. Imported scene
  // inventories may retain the original splice directory instead.
  if (key === 'general/moon' || key === 'spliced/moon') return 'sun';
  if (key === 'general/moon_dark' || key === 'spliced/moon_dark') return 'dark_sun';
}
