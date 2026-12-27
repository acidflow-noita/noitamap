/**
 * World placement rules based on noita-telescope (MIT, copyright 2026 Lymm).
 * See ../telescope/starting-equipment/LICENSE.txt for the notice.
 */
import { visitProjection, type ProjectedSpawns } from '../telescope/spawn-projection';
import type { POI } from '../telescope/telescope-adapter';
import { getWorldSize } from './biome-layout';
import { PLANE_STRIDE, tileToWorldCoordinates } from './generation-utils';

export { PLANE_STRIDE, tileToWorldCoordinates };

export type SpawnSite = { sourceBiome: string; x: number; y: number; spawnFunctionIndex: number; openPath?: true };
export type ScanSite = SpawnSite & {
  callback?: string;
  direct?: boolean;
  enemies?: POI;
  fromPixelScene: boolean;
  sceneCenterX?: number;
  sceneCenterY?: number;
};

type Layer = {
  biomeName: string; buffer?: Uint8Array | null; mineContacts?: Uint8Array;
  width?: number; mapH?: number; minX?: number; minY?: number;
};
type Markers = Record<string, readonly { color: unknown }[]>;

/** JS fallback for the native Wang prescan. Read the current table afresh,
 * keeping the first index even if that callback has been disabled. */
export function scanWangLayers(layers: readonly Layer[], ng: boolean, mode: string, markers: Markers) {
  const result: SpawnSite[] = [];
  const possible = new Uint8Array(2048);
  const indices = new Map<number, number>();
  for (const { buffer, biomeName, width, mapH, minX, minY, mineContacts } of layers) {
    if (!buffer || !width || !mapH || minX === undefined || minY === undefined) continue;
    const table = markers[biomeName];
    if (!table?.length) continue;
    indices.clear();
    possible.fill(0);
    for (let i = 0; i < table.length; i++) {
      const color = table[i].color;
      if (typeof color !== 'number' || color === 0 || color === 0xffffff || indices.has(color)) continue;
      indices.set(color, i);
      possible[Math.imul(color, 0x9e3779b1) >>> 21] = 1;
    }
    if (!indices.size) continue;
    const origin = tileToWorldCoordinates(minX, minY, 0, 0, 0, 0, ng, mode);
    const first = width * 4;
    const end = Math.min(first + width * mapH, Math.ceil(buffer.length / 3));
    for (let cell = first, i = first * 3; cell < end; cell++, i += 3) {
      const rgb = (buffer[i] << 16) | (buffer[i + 1] << 8) | buffer[i + 2];
      if (!possible[Math.imul(rgb, 0x9e3779b1) >>> 21]) continue;
      const spawnFunctionIndex = indices.get(rgb);
      if (spawnFunctionIndex === undefined) continue;
      const offset = cell - first;
      const row: SpawnSite = { sourceBiome: biomeName,
        x: origin.x + (offset % width) * 10, y: origin.y + Math.floor(offset / width) * 10, spawnFunctionIndex };
      if (mineContacts?.[cell]) row.openPath = true;
      result.push(row);
    }
  }
  return result;
}

export function scanAxis(position: number) {
  if (Number.isSafeInteger(position)) {
    const phase = (position & 511) % 10;
    return position + ((phase <= 5 ? 10 : 20) - phase);
  }
  const phase = (Math.floor(position / 512) * 512 % 10 + 10) % 10;
  const delta = ((phase - position) % 10 + 10) % 10;
  return position + (delta >= 5 ? delta : delta + 10);
}

function passesAxis(position: number, offset: number) {
  const base = Math.floor(position / 512) * 512;
  const start = Math.round((position + 5 + offset) / 10) * 10 - offset;
  return position < base + 511 && start <= base + 510;
}

/** The native packet has already passed the chunk and elevator gates.
 * A single temporary row is sufficient for ordinary, unprojected sites. */
export function visitTileSites(sites: SpawnSite[] | ProjectedSpawns, ng: number, pw: number, plane: number,
  mode: string, visit: (site: ScanSite) => void, emit?: (row: POI) => void) {
  const width = getWorldSize(ng > 0, mode);
  const dx = pw * (width * 512 - (ng > 0 || mode === 'nightmare' ? 8 : 0));
  const dy = plane * PLANE_STRIDE;
  if (!Array.isArray(sites)) return visitProjection(sites, plane, dx, dy, visit, emit);
  const row: ScanSite = { sourceBiome: '', x: 0, y: 0, spawnFunctionIndex: 0, openPath: undefined, fromPixelScene: false };
  for (const site of sites) {
    const x = site.x + dx, y = site.y + dy;
    if (!passesAxis(x, width * 256) || !passesAxis(y, 7168)) continue;
    row.sourceBiome = site.sourceBiome;
    row.x = x;
    row.y = y;
    row.spawnFunctionIndex = site.spawnFunctionIndex;
    row.openPath = site.openPath;
    visit(row);
  }
}
