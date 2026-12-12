import { expect, it } from 'vitest';
import * as full from '../lib/noita-telescope-vm/js/perks.js';
import * as light from '../lib/noita-telescope/js/perks.js';
import { generateHolyMountainShops } from '../lib/noita-telescope-vm/js/temple_generation.js';
import { templePerks } from '../src/telescope/temple-perks';

const seed = 786433191;
function shops(mode: string, level: number, pw: number) {
  return generateHolyMountainShops(seed, level, pw, {}, mode);
}

for (const [name, api] of [['full', full], ['light', light]] as const) {
  it('uses the Nightmare opening deal and five native altar positions in ' + name, () => {
    // Noita developer build, Dec 12, entering each room in order.
    const perks = templePerks(shops('nightmare', 0, 0), seed, 0, 0, 'nightmare', api);
    expect(perks.map(p => p.perk)).toEqual([
      'FOOD_CLOCK', 'REPELLING_CAPE', 'SAVING_GRACE',
      'REVENGE_TENTACLE', 'HOMUNCULUS', 'RADAR_ENEMY',
      'CORDYCEPS', 'EXTRA_SLOTS', 'CONTACT_DAMAGE',
      'WORM_SMALLER_HOLES', 'ANGRY_LEVITATION', 'GLOBAL_GORE',
      'ALWAYS_CAST', 'MEGA_BEAM_STONE', 'VOMIT_RATS',
    ]);
    expect(perks.map(p => [p.x, p.y])).toEqual(
      [1410, 3970, 6530, 10626, 13181].flatMap(y => [-22, -2, 18].map(x => [x + (y === 13181 ? 2592 : 0), y])));
    expect(perks[12].alwaysCast).toEqual(api.getAlwaysCasts(seed, 0, 2570, 13181));
  });

  it('preserves Regular order and marks history-dependent NG+ and side-world slots in ' + name, () => {
    const regular = templePerks(shops('normal', 0, 0), seed, 0, 0, 'normal', api);
    const { allTemplePerks } = api.getAllTemplePerks(seed, 0, 0);
    const summary = ({ perk, x, y, alwaysCast, hypotheticalGamble }: any) => [perk, x, y, alwaysCast, hypotheticalGamble];
    expect(regular.map(summary)).toEqual(allTemplePerks.flat().map(summary));
    const ng = templePerks(shops('normal', 7, 0), seed, 7, 0, 'normal', api);
    expect(ng.map(p => [p.x, p.y])).toEqual(
      [1410, 2946, 6530, 10626, 13181].flatMap(y => [-22, -2, 18].map(x => [x + (y === 13181 ? 2592 : 0), y])));
    expect(ng.every(p => p.unknown && !p.perk)).toBe(true);
    for (const pw of [-1, 1]) {
      for (const [mode, level] of [['normal', 7], ['nightmare', 0]] as const) {
        const side = templePerks(shops(mode, level, pw), seed, level, pw, mode, api);
        expect(side).toHaveLength(12);
        expect(side[0]).toMatchObject({ unknown: true, x: pw * 32768 - 22, y: 1410 });
        expect(side.some(p => p.y === 13181)).toBe(false);
      }
    }
  });
}
