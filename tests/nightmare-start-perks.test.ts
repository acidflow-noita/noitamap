import { expect, it, vi } from 'vitest';
import { generate } from '../lib/noita-telescope-vm/test/helpers/generate.mjs';
import { getPerkDeck } from '../lib/noita-telescope-vm/js/perks.js';
import { getPerkDeck as approximateDeck } from '../lib/noita-telescope/js/perks.js';
import { nightmareStartPerks } from '../src/telescope/nightmare-start-perks';

it('matches the four Nightmare spawn_all_perks pickups in the generated starting hall', async () => {
  const seed = 786433191;
  const { biomeData, W, GENERATOR_CONFIG } = await generate({ seed, gameMode: 'nightmare' });
  const cell = biomeData.pixels.indexOf(GENERATOR_CONFIG.mountain_hall.color);
  expect(cell).toBeGreaterThanOrEqual(0);
  const hall = { key: 'mountain/hall', x: (cell % W - W / 2) * 512, y: (Math.floor(cell / W) - 14) * 512 };
  // Two independent Noita dev runs on 2026-12-12 logged these spawn_perk
  // identities and perk.xml positions from the callback at (622, -94).
  for (const deck of [getPerkDeck, approximateDeck]) {
    const items = nightmareStartPerks(seed, [hall], deck);
    expect(items.map(p => [p.perk, p.x, p.y])).toEqual([
      ['PROJECTILE_HOMING_SHOOTER', 632, -94],
      ['IRON_STOMACH', 652, -94],
      ['REVENGE_TENTACLE', 672, -94],
      ['EDIT_WANDS_EVERYWHERE', 652, -118],
    ]);
    expect(items.every(p => p.type === 'item' && p.item === 'perk' && p.biome === 'mountain_hall')).toBe(true);
    expect(items[3].fixed).toBe(true);
  }
});

it('deals once relative to the hall and never invents a missing deck identity', () => {
  const deck = vi.fn(() => ['GAMBLE', 'EXTRA_PERK']);
  const hall = { key: 'mountain/hall', x: -512, y: 0 };
  expect(nightmareStartPerks(1, [{ ...hall, key: 'mountain/hall_r' }], deck)).toEqual([]);
  const items = nightmareStartPerks(17, [hall, hall], deck);
  expect(deck).toHaveBeenCalledExactlyOnceWith(17, 0, {}, ['EDIT_WANDS_EVERYWHERE'], 'nightmare');
  expect(items.map(p => [p.x, p.y])).toEqual([[-392, 418], [-372, 418], [-352, 418], [-372, 394]]);
  expect(items[2]).toMatchObject({ unknown: true });
  expect(items[2].perk).toBeUndefined();
});
