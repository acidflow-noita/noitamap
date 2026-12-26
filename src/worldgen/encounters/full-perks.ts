import { GetRandomActionWithType } from 'noita-telescope-full-pixels/spell_generator.js';
import { alwaysCast } from './perks';
export { getPerkDeck, getGamblePerks } from './perks';

export function getAlwaysCasts(seed: number, ng: number, x: number, y: number) {
  return alwaysCast(GetRandomActionWithType, seed, ng, x, y);
}
