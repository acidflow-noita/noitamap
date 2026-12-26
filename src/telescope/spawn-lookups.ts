type Spell = { name: string; type: number; spawn_probabilities: readonly number[] };
type SpellPool = { indices: number[]; weights: number[] };
const spellPools = new WeakMap<readonly Spell[], Map<unknown, SpellPool[]>>();
const anySpell = Symbol();

/** Keep the two original floating-point passes in source order. Only static
 * zero weights and the type filter are indexed. Unlocks remain live. */
export function chooseSpell(spells: readonly Spell[], enabled: boolean[], level: number,
  typed: boolean, type: number, multiplier: number) {
  let groups = spellPools.get(spells);
  if (!groups) { groups = new Map(); spellPools.set(spells, groups); }
  const key = typed ? type : anySpell;
  let levels = groups.get(key);
  if (!levels) { levels = []; groups.set(key, levels); }
  if (!levels[level]) {
    const indices: number[] = [], weights: number[] = [];
    for (let i = 0; i < spells.length; i++) {
      const spell = spells[i];
      if (typed && spell.type !== type) continue;
      const weight = spell.spawn_probabilities[level];
      if (weight !== 0) { indices.push(i); weights.push(weight); }
    }
    levels[level] = { indices, weights };
  }
  const { indices, weights } = levels[level];
  let total = 0;
  for (let i = 0; i < indices.length; i++) if (enabled[indices[i]]) total += weights[i];
  let left = total * multiplier;
  for (let i = 0; i < indices.length; i++) {
    const index = indices[i], probability = weights[i];
    if (!enabled[index]) continue;
    if ((!typed || probability > 0) && probability >= left) return typed ? spells[index] : spells[index].name;
    left -= probability;
  }
  return '';
}

type Shape = readonly number[];
type Parameters = { actions_per_round: number; shuffle_deck_when_empty: number; deck_capacity: number };
const groupsByShapes = new WeakMap<readonly Shape[], Shape[][] | null>();
const deckOffsets = [0, -1, 1, -2, 2, -3, 3, -4, 4];

function indexShapes(shapes: readonly Shape[]) {
  const groups: Shape[][] = [];
  for (let i = 0; i < shapes.length; i++) {
    const shape = shapes[i], actions = shape[6], shuffle = shape[7], deck = shape[8];
    // The sprite number also gives the original tie order.
    if (shape[0] !== i || !Number.isInteger(actions) || actions < 0 || actions > 2 ||
        (shuffle !== 0 && shuffle !== 1) || !Number.isInteger(deck) || deck < 0 || deck > 7) return null;
    (groups[(2 * actions + shuffle) * 8 + deck] ??= []).push(shape);
  }
  return groups;
}

/** Action and shuffle differences cost at least 20 and 30 points. Each deck
 * step costs five. Visit nearby decks first and skip a group only if its best
 * possible score is worse. Equal scores prefer the later sprite. Exact matches
 * all share one group, so their random draws stay in source order. */
export function nearbyShape(shapes: readonly Shape[], target: Parameters,
  score: (gun: Parameters, shape: Shape) => number, random: { Random(low: number, high: number): number }) {
  const { actions_per_round: actions, shuffle_deck_when_empty: shuffle, deck_capacity: capacity } = target;
  if (!Number.isInteger(actions) || actions < 0 || actions > 2 ||
      (shuffle !== 0 && shuffle !== 1) || !(capacity >= 0 && capacity <= 7)) return;
  let groups = groupsByShapes.get(shapes);
  if (groups === undefined) {
    groups = indexShapes(shapes);
    groupsByShapes.set(shapes, groups);
  }
  if (!groups) return;
  const start = (2 * actions + shuffle) * 8, center = Math.round(capacity);
  let best: Shape | undefined, limit = 20;
  for (const offset of deckOffsets) {
    const deck = center + offset;
    if (deck < 0 || deck > 7 || 5 * Math.abs(capacity - deck) > limit) continue;
    const group = groups[start + deck];
    if (!group) continue;
    for (const shape of group) {
      const diff = score(target, shape);
      if (diff < limit || (diff === limit && (!best || shape[0] > best[0]))) {
        best = shape;
        limit = diff;
        if (diff === 0 && random.Random(0, 100) < 33) return best;
      }
    }
  }
  if (limit < 20) return best;
}

const namesByPath = new Map<string, string>();

/** Enemy definitions repeatedly reference the same finite set of XML files. */
export function shortEntity(path: string) {
  let name = namesByPath.get(path);
  if (name === undefined) {
    name = path.slice(path.lastIndexOf('/') + 1).replace('.xml', '');
    namesByPath.set(path, name);
  }
  return name;
}
