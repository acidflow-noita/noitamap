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
type Parameters = { actions_per_round: number; shuffle_deck_when_empty: number };
const groupsByShapes = new WeakMap<readonly Shape[], Shape[][] | null>();

/** Action-count and shuffle discrepancies cost at least 20 and 30 points.
 * An exact-group score under 20 excludes every outside shape. Zero-score
 * RNG ties still visit all candidates in original order. */
export function nearbyShape(shapes: readonly Shape[], target: Parameters,
  score: (gun: Parameters, shape: Shape) => number, random: { Random(low: number, high: number): number }) {
  const actions = target.actions_per_round, shuffle = target.shuffle_deck_when_empty;
  if (!Number.isInteger(actions) || !Number.isInteger(shuffle)) return;
  let groups = groupsByShapes.get(shapes);
  if (groups === undefined) {
    groups = [];
    for (const shape of shapes) {
      if (!Number.isInteger(shape[6]) || !Number.isInteger(shape[7]) || shape[7] < 0 || shape[7] > 1) {
        groups = null;
        break;
      }
      (groups[2 * shape[6] + shape[7]] ??= []).push(shape);
    }
    groupsByShapes.set(shapes, groups);
  }
  const group = groups?.[2 * actions + shuffle];
  if (!group) return;
  let best: Shape | undefined, limit = 20;
  for (const shape of group) {
    const diff = score(target, shape);
    if (diff <= limit) {
      best = shape;
      limit = diff;
      if (diff === 0 && random.Random(0, 100) < 33) break;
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
