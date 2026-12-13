type TileSpawn = { sourceBiome: string; x: number; y: number; spawnFunctionIndex: number; openPath?: true };
type PackedSpawns = { biomes: string[]; rows: Int32Array };
export type WorkerSpawns = TileSpawn[] | PackedSpawns;

export function isWorkerSpawns(input: unknown): input is WorkerSpawns {
  if (Array.isArray(input)) return true;
  const packet = input as PackedSpawns | null;
  return Array.isArray(packet?.biomes) && packet.rows instanceof Int32Array && packet.rows.length % 4 === 0;
}

/** Store the optional Mines flag in the sign of the zero-based biome index
 * (ones' complement keeps index zero distinguishable). Pack before crossing
 * from the layout worker to the page and then to every parallel world. The
 * page retains the buffer for retries and never expands it on a normal scan. */
export function packWorkerSpawns(spawns: TileSpawn[]): WorkerSpawns {
  const biomes: string[] = [];
  const indices = new Map<string, number>();
  const rows = new Int32Array(4 * spawns.length);
  for (let i = 0; i < spawns.length; i++) {
    const spawn = spawns[i];
    const { sourceBiome, x, y, spawnFunctionIndex } = spawn;
    // Fall back to the original records if an alternate generator changes
    // the representation. In particular, never truncate coordinates.
    if (typeof sourceBiome !== 'string' || Object.keys(spawn).length !== (spawn.openPath === true ? 5 : 4) ||
      !Object.is(x, x | 0) || !Object.is(y, y | 0) || !Object.is(spawnFunctionIndex, spawnFunctionIndex | 0))
      return spawns;
    let biome = indices.get(sourceBiome);
    if (biome === undefined) {
      biome = biomes.length;
      indices.set(sourceBiome, biome);
      biomes.push(sourceBiome);
    }
    rows[4 * i] = spawn.openPath === true ? ~biome : biome;
    rows[4 * i + 1] = x;
    rows[4 * i + 2] = y;
    rows[4 * i + 3] = spawnFunctionIndex;
  }
  return { biomes, rows };
}

export function unpackWorkerSpawns(spawns: WorkerSpawns): TileSpawn[] {
  if (Array.isArray(spawns)) return spawns;
  const { biomes, rows } = spawns;
  const result = new Array<TileSpawn>(rows.length / 4);
  for (let i = 0; i < rows.length; i += 4) {
    const index = rows[i];
    const sourceBiome = biomes[index < 0 ? ~index : index];
    if (typeof sourceBiome !== 'string') throw new Error('Invalid spawn biome index');
    result[i / 4] = { sourceBiome, x: rows[i + 1], y: rows[i + 2], spawnFunctionIndex: rows[i + 3] };
    if (index < 0) result[i / 4].openPath = true;
  }
  return result;
}

/** At local offsets 36..465 the next scan point is 50..470. Both points
 * are inside one chunk, the scan cannot wobble, and the marker is clear
 * of the blocked edge. For these sites both lookups in the pinned forks
 * therefore return the same name. Keep all other sites on the full path.
 * Undefined requests that fallback, null denotes a genuine unnamed biome. */
export function interiorSpawnBiome(
  data: { pixels: Uint32Array; heavenPixels: Uint32Array; hellPixels: Uint32Array },
  width: number, x: number, y: number, names: Record<number, string>,
): string | null | undefined {
  const tx = x & 511, ty = y & 511;
  if (tx < 36 || tx > 465 || ty < 36 || ty > 465 ||
      (x | 0) !== x || (y | 0) !== y || x > 0x7fffffff - width * 256 || y > 0x7fffffff - 7168) return;
  const column = (((x >> 9) + width / 2) % width + width) % width;
  const row = (y >> 9) + 14;
  const band = row < 0 ? data.heavenPixels : row > 47 ? data.hellPixels : data.pixels;
  const color = band[(row < 0 ? 0 : row > 47 ? 47 : row) * width + column] & 0xffffff;
  // Heaven and Hell broadcast the terminal rows. An alternate map with
  // different clamped and wrapped cells must retain both original lookups.
  if ((row < 0 || row > 47) && (band[((row % 48 + 48) % 48) * width + column] & 0xffffff) !== color) return;
  return names[color] || null;
}
