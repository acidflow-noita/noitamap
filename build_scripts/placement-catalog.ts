import { gunzipSync } from 'node:zlib';
import { decodeScenePack } from '../src/telescope/scene-pack.ts';
import type { WorkerScenes } from '../src/telescope/worker-scenes.ts';
import type { PlacementRow } from '../src/worldgen/placement-catalog.ts';

const sceneKeys = ['key', 'biome', 'name', 'dir', 'loadGen', 'imgElement', 'width', 'height', 'isCosmetic',
  'hasAir', 'hasBiomeFill', 'skipEdgeTextures', 'visualArt', 'artName', 'artMask', 'backgroundArt', 'variants'];
const pointKeys = ['sourceBiome', 'x', 'y', 'spawnFunctionIndex'];
const flags = ['isCosmetic', 'hasAir', 'hasBiomeFill', 'skipEdgeTextures'];
function sameKeys(record: object, expected: string[]) {
  const keys = Object.keys(record);
  return expected.length === keys.length && keys.every((key, i) => key === expected[i]);
}

/** Future catalogue fields or spawns with a different source biome use
 * the normal complete scene pack without dropping their information. */
export function encodePlacements(scenes: WorkerScenes): string | undefined {
  const keys = Object.keys(scenes.data);
  if (scenes.version !== 1 || !scenes.fullPixels || !keys.length || !sameKeys(scenes.spawns, keys)) return;
  const rows: PlacementRow[] = [];
  for (const key of keys) {
    const source = scenes.data[key], points = scenes.spawns[key];
    if (key === '__proto__' || !source || !sameKeys(source, sceneKeys) || source.key !== key ||
        typeof source.name !== 'string' || typeof source.biome !== 'string' || typeof source.dir !== 'string' ||
        !Number.isSafeInteger(source.width) || !Number.isSafeInteger(source.height) ||
        (source.artName !== null && typeof source.artName !== 'string') ||
        (source.backgroundArt !== null && typeof source.backgroundArt !== 'string') ||
        (source.artMask !== null && !(source.artMask instanceof Uint8Array)) ||
        source.loadGen !== 0 || source.imgElement !== null || source.visualArt !== null ||
        !source.variants || Object.getPrototypeOf(source.variants) !== Object.prototype ||
        Object.keys(source.variants).length || !Array.isArray(points) ||
        flags.some(field => typeof source[field] !== 'boolean')) return;
    const bits = flags.reduce((mask, name, i) => source[name] ? mask | (1 << i) : mask, 0);
    const row: PlacementRow = [key, source.biome, source.name, source.dir, source.width, source.height,
      bits, source.artName, source.backgroundArt];
    for (const point of points) {
      if (!point || !sameKeys(point, pointKeys) || point.sourceBiome !== source.biome ||
          !Number.isSafeInteger(point.x) || !Number.isSafeInteger(point.y) ||
          !Number.isSafeInteger(point.spawnFunctionIndex)) return;
      row.push(point.x, point.y, point.spawnFunctionIndex);
    }
    rows.push(row);
  }
  return JSON.stringify(rows);
}

export function placementInput(source: Buffer, pack: { packedBytes: number; scenes: number }, provenance: string) {
  const bytes = gunzipSync(source, { maxOutputLength: pack.packedBytes });
  if (bytes.byteLength !== pack.packedBytes) throw Error('Prepared scene size mismatch');
  const scenes = decodeScenePack(Uint8Array.from(bytes).buffer, provenance);
  if (!scenes.fullPixels || Object.keys(scenes.data).length !== pack.scenes)
    throw Error('Prepared scene fork/count mismatch');
  return encodePlacements(scenes);
}
