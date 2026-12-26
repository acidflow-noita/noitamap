import type { WorkerScenes } from '../telescope/worker-scenes';

export type PlacementRow = [
  key: string, biome: string, name: string, dir: string, width: number, height: number,
  flags: number, artName: string | null, background: string | null, ...points: number[],
];

/** Only the full placement worker imports this table. Its placements use
 * dimensions, scene rules and spawn coordinates. Rendering owns a separate
 * copy of the complete catalogue including the visual coverage masks. */
export function placementCatalog(encoded: string): WorkerScenes {
  const rows: PlacementRow[] = JSON.parse(encoded);
  const data: WorkerScenes['data'] = {}, spawns: WorkerScenes['spawns'] = {};
  for (const row of rows) {
    const [key, biome, name, dir, width, height, flags, artName, backgroundArt] = row;
    if (key === '__proto__' || row.length < 9 || (row.length - 9) % 3 !== 0)
      throw Error('Invalid placement row');
    data[key] = {
      key, biome, name, dir, loadGen: 0, imgElement: null, width, height,
      isCosmetic: !!(flags & 1), hasAir: !!(flags & 2), hasBiomeFill: !!(flags & 4),
      skipEdgeTextures: !!(flags & 8), visualArt: null, artName, artMask: null, backgroundArt, variants: {},
    };
    const points = new Array((row.length - 9) / 3);
    for (let i = 9, j = 0; i < row.length; i += 3)
      points[j++] = { sourceBiome: biome, x: row[i], y: row[i + 1], spawnFunctionIndex: row[i + 2] };
    spawns[key] = points;
  }
  return { version: 1, fullPixels: true, data, spawns };
}
