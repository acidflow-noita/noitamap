/**
 * Placement rules adapted from noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import type { POI } from '../telescope/telescope-adapter';
import { getWorldSize } from './biome-layout';
import { NollaPrng } from './nolla';

type Perks = object;
export type GenerateWand = (seed: number, ng: number, x: number, y: number, name: string, perks: Perks) => POI;
interface RoomRules {
  generate: GenerateWand;
  altar(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks, mode: string): POI;
  wandType(seed: number, ng: number, x: number, y: number, biome: string): string;
  round(n: number): number;
  randomSpell(random: NollaPrng): string;
  action(seed: number, ng: number, x: number, y: number, tier: number, offset: number): string;
}

const eyeSlots = [[-3992, 5380], [-3971, 5397], [-3949, 5414], [-3926, 5428],
  [-3758, 5424], [-3735, 5410], [-3713, 5393], [-3692, 5376]];
const greek = ['ALPHA', 'OMEGA', 'GAMMA', 'MU', 'ZETA', 'PHI', 'TAU', 'SIGMA'];
const pyramidDeck = ['NOLLA', 'DAMAGE_RANDOM', 'RANDOM_SPELL', 'RANDOM_PROJECTILE', 'RANDOM_MODIFIER',
  'RANDOM_STATIC_PROJECTILE', 'DRAW_RANDOM', 'DRAW_RANDOM_X3', 'DRAW_3_RANDOM'];
const orbits = ['ORBIT_DISCS', 'ORBIT_FIREBALLS', 'ORBIT_LASERS', 'ORBIT_LARPA'];
const normalWidth = 512 * 70;

function spell(card: string, x: number, y: number) {
  return { type: 'item', item: 'spell', spell: card, x, y };
}

function boss(seed: number, pw: number, pyramid: boolean): POI {
  const x = (pyramid ? 9984 : -4864) + pw * normalWidth, y = pyramid ? -768 : 768;
  const random = new NollaPrng(0), deck = (pyramid ? pyramidDeck : greek).slice();
  random.SetRandomSeed(seed, pw, pyramid ? 44 : 60);
  random.Next();
  const items = [];
  for (let i = 0; i < 4; i++) {
    const index = random.Random(1, deck.length) - 1;
    items.push(spell(deck[index], x, y));
    deck.splice(index, 1);
  }
  return { type: pyramid ? 'pyramid_boss' : 'alchemist_boss', items, x, y,
    biome: pyramid ? 'pyramid_top' : 'secret_lab' };
}

function portal(seed: number): POI {
  const random = new NollaPrng(0);
  return { type: 'item', item: 'portal', x: -2450 + random.ProceduralRandom(seed, 209, 13) * 4350,
    y: 6700 + random.ProceduralRandom(seed, 211, 1.9) * 1300, biome: 'rainforest' };
}

export function createRoomPlacements(r: RoomRules) {
  function eyeRoom(seed: number, ng: number, pw: number, mode = 'normal'): POI {
    const dx = pw * 512 * getWorldSize(ng > 0, mode), random = new NollaPrng(0);
    const items = eyeSlots.map(([x, y]) => {
      random.SetRandomSeed(seed + ng, x + dx, y);
      return spell(r.randomSpell(random), x + dx, y);
    });
    return { type: 'eye_room', items, x: -3850 + dx, y: 5400, biome: 'snowcastle_hourglass_chamber' };
  }

  function hourglass(seed: number): POI {
    const right = new NollaPrng(0).ProceduralRandom(seed, 0, 0) > 0.5;
    const x = right ? 1486 : -2510, items = [];
    for (let i = 0; i < 4; i++) {
      const px = x + (right ? 305 : 134) + 24 * i;
      items.push(spell(r.action(seed, 0, px, 5481, 2, 0), px, 5481));
    }
    return { type: 'shop', items, x: x + 256, y: 5376, side: right ? 'right' : 'left', biome: 'snowcastle_cavern' };
  }

  function endShop(seed: number, ng: number, plane: number): POI | null {
    if (plane !== 1 && plane !== -1) return null;
    const y = plane === 1 ? 24576 : -13954;
    const items = [41, 78, 114, 149, 184, 215].map(x => spell(r.action(seed, ng, x, y + 148, 10, 0), x, y + 148));
    return { type: 'shop', items, x: 128, y: y + 128, biome: plane === 1 ? 'the_end' : 'the_sky' };
  }

  function altar(seed: number, ng: number, x: number, y: number, biome: string, perks: Perks, mode: string) {
    const item = r.altar(seed, ng, x, y, biome, perks, mode);
    item.biome = biome;
    return item;
  }

  function cube(seed: number, ng: number, pw: number, perks: Perks = {}, mode = 'normal') {
    return altar(seed, ng, -4258 + pw * 512 * getWorldSize(ng > 0, mode), 2351, 'excavationsite_cube_chamber', perks, mode);
  }

  function snowyRoom(seed: number, pw: number, perks: Perks = {}, mode = 'normal') {
    const dx = pw * normalWidth, biome = 'snowcave_secret_chamber';
    return [altar(seed, 0, 3917 + dx, 4393, biome, perks, mode), altar(seed, 0, 4023 + dx, 4420, biome, perks, mode)];
  }

  function egg(seed: number, ng: number, pw: number, perks: Perks = {}, mode = 'normal') {
    const x = -4730 + pw * 512 * getWorldSize(ng > 0, mode), y = 15161;
    const name = r.wandType(seed, ng, x + 5, y, 'robot_egg');
    // Both coordinate axes use the same procedural input.
    const jitter = new NollaPrng(0).ProceduralRandom(seed + ng, x + 6, y + 5) * 8;
    const wand = r.generate(seed, ng, r.round(x + 1 + jitter), r.round(y + 1 + jitter), name, perks);
    wand.biome = 'robot_egg';
    return wand;
  }

  function triangle(seed: number, pw: number): POI {
    // All four cards share one position even though they have distinct seeds.
    const x = 2831 + pw * normalWidth, y = 11561, random = new NollaPrng(0), items = [];
    for (let i = 0; i < 4; i++) {
      random.SetRandomSeed(seed, i, 10 + pw);
      items.push(spell(r.randomSpell(random), x, y));
    }
    return { type: 'triangle_boss', items, x, y, biome: 'wizardcave_entrance' };
  }

  function getDragonDrops(seed: number, ng: number, biome: string, x: number, y: number,
    perks: Perks = {}, mode = 'normal'): POI {
    const width = getWorldSize(ng > 0, mode) * 512;
    const pw = Math.floor((x + width / 2) / width);
    const card = new NollaPrng(0).ProceduralRandomi(seed + ng, pw, 540, 1, orbits.length);
    const items = [{ type: 'item', item: 'heart', x: x - 16, y },
      r.generate(seed, ng, x + 16, y, 'wand_unshuffle_06', perks), spell(orbits[card - 1], x - 16, y)];
    return { type: 'dragon', items, x, y, biome };
  }

  function getPitBossDrops(seed: number, ng: number, biome: string, x: number, y: number,
    perks: Perks = {}): POI & { items: POI[] } {
    return { type: 'pit_boss', items: [r.generate(seed, ng, x - 24, y, 'wand_unshuffle_05', perks),
      r.generate(seed, ng, x + 24, y, 'wand_level_06', perks)], x, y, biome };
  }

  return { portal, eyeRoom, hourglass, endShop, cube, snowyRoom, egg, triangle, getDragonDrops, getPitBossDrops,
    alchemist: (seed: number, pw: number) => boss(seed, pw, false),
    pyramid: (seed: number, pw: number) => boss(seed, pw, true),
    dragon: (seed: number, pw: number) => getDragonDrops(seed, 0, 'dragoncave', 2344 + pw * normalWidth, 7473) };
}
