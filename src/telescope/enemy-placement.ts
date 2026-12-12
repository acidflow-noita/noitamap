interface Enemy {
  entity?: string;
  min_count?: number;
  max_count?: number;
  offset_x?: number;
  offset_y?: number;
}
type Spawn = Enemy & { entities?: (Enemy | string)[] };
interface Random {
  Seed: number;
  SetRandomSeed(seed: number, x: number, y: number): void;
  Next(): number;
}

// Noita's two-argument ProceduralRandom returns a double. Its four-argument
// overload scales a float to the supplied range, including group counts.
export function enemyRoll(random: Random) {
  random.Next();
  return random.Seed * 4.656612875e-10;
}

/** BiomeMapGetVerticalPositionInsideBiome (Steam 9dbd52c, 0x87df10)
 * measures from the first to last matching row in this column. Disjoint
 * patches count toward the same span. The column wraps, the row clamps. */
export function biomeDepth(pixels: Uint32Array, x: number, y: number) {
  const width = pixels.length / 48;
  const px = Math.floor(Math.trunc(x + width * 256) / 512);
  const column = ((px % width) + width) % width;
  const mapY = y + 14 * 512;
  const row = Math.max(0, Math.min(47, Math.floor(mapY / 512)));
  const color = pixels[row * width + column];
  let top = 0, bottom = 47;
  while (top < row && pixels[top * width + column] !== color) top++;
  while (bottom > row && pixels[bottom * width + column] !== color) bottom--;
  return Math.fround(Math.fround(mapY - top * 512) / ((bottom - top + 1) * 512));
}

export function allowEnemySpawn(biomeData: { pixels?: Uint32Array }, biome: string, fn: string,
  x: number, y: number, roll: number, openPath?: boolean) {
  if (fn !== 'spawn_small_enemies' && fn !== 'spawn_big_enemies') return true;
  const mines = biome === 'coalmine' && openPath;
  const pixels = biomeData?.pixels;
  if ((!mines && biome !== 'excavationsite') || !pixels?.length || pixels.length % 48) return true;
  const depth = biomeDepth(pixels, x, y);
  const small = fn === 'spawn_small_enemies';
  return roll <= (mines ? (small ? 2.1 * depth + 0.2 : 1.75 * depth - 0.1)
    : (small ? 2.5 * depth + 0.35 : 2.1 * depth));
}

function spread(biome: string, fn: string, choice: Spawn) {
  if ((biome === 'coalmine' || biome === 'coalmine_alt') &&
      (fn === 'spawn_small_enemies' || fn === 'spawn_big_enemies')) {
    // director_helpers.lua::spawn_with_limited_random permits horizontal
    // jitter for the whole group if any member belongs to the biome list.
    const matches = (item: Enemy | string) => {
      const path = typeof item === 'string' ? item : item.entity;
      return path?.endsWith('/fungus.xml') || path?.endsWith(biome === 'coalmine' ? '/longleg.xml' : '/frog.xml');
    };
    return matches(choice) || choice.entities?.some(matches) ? 'horizontal' : 'fixed';
  }
  if (fn === 'spawn_nest' && biome === 'excavationsite') return 'fixed';
  if (fn === 'spawn_turret' && ['robobase', 'snowcastle', 'vault', 'vault_frozen'].includes(biome)) return 'fixed';
  if ((biome === 'the_end' || biome === 'the_sky') &&
      (fn === 'spawn_unique_enemy' || fn === 'spawn_large_enemies')) return 'fixed';
  if (['crypt', 'pyramid', 'wizardcave'].includes(biome) &&
      ['spawn_unique_enemy', 'spawn_large_enemies', 'spawn_ghost_crystal', 'spawn_scavengers'].includes(fn))
    return 'fixed';
  return 'both';
}

/** Lua's entity_load_camera_bound addresses group members from 1. An
 * individual, grouped string, and grouped record use different RNG sites. */
export function placeEnemyGroup(random: Random, seed: number, x: number, y: number,
  choice: Spawn, biome: string, fn: string,
  emit: (path: string, x: number, y: number, primary: boolean) => void) {
  const jitter = spread(biome, fn, choice);
  function draw(rx: number, ry: number, min: number, max: number) {
    if (min === max) return min;
    random.SetRandomSeed(seed, rx, ry);
    return Math.fround(min + Math.fround(Math.fround(enemyRoll(random)) * (max - min)));
  }
  function member(item: Enemy | string, group: number) {
    const spec = typeof item === 'string' ? undefined : item;
    const path = typeof item === 'string' ? item : item.entity;
    if (!path) return;
    const min = spec?.min_count ?? 1;
    const count = draw(x + group, y, min, spec?.max_count ?? min);
    for (let i = 1; i <= count; i++) {
      // Both axes use the same procedural input, so one sample suffices.
      const delta = jitter === 'fixed' ? 0 : draw(x + (group || i), y + (group && spec ? i : 0), -4, 4);
      emit(path, x + delta + (spec?.offset_x ?? 0),
        y + (jitter === 'both' ? delta : 0) + (spec?.offset_y ?? 0), group === 0);
    }
  }
  if (choice.entities) {
    for (let j = 0; j < choice.entities.length; j++) member(choice.entities[j], j + 1);
  }
  if (choice.entity) member(choice, 0);
}
