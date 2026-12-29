import type { TerrainScene } from '../telescope/terrain-scenes';
import { capture, holyMountains } from './static-sources.json';

export const EMPTY_BASIN = 'temple/altar_top';
export const BASIN_ROWS = 121; // Upper bowl through its brick floor. The separate cup starts at 215.
export const capturedBasin = (room: Pick<TerrainScene, 'x' | 'y'>) =>
  holyMountains.surfaceAudit.captures.find(c => c.sceneX === room.x && c.sceneY === room.y)?.key ?? EMPTY_BASIN;

// Only indexed, unambiguous upper rooms on the verified Regular base.
// Parallel worlds have independent rolls. The ending is a different room.
export function basinPlacements(rooms: readonly TerrainScene[]) {
  const { depthChunks, startChunks, widthChunks, offsetY } = holyMountains;
  const placements = new Map<string, TerrainScene | null>();
  for (const room of rooms) {
    if (room.width !== 512 || room.height !== 300 || room.x % 512 !== 0 ||
        !holyMountains.sources.includes(room.key) || room.key === 'temple/altar_top_ending') continue;
    const world = Math.floor(room.x / capture.worldWidth + 0.5);
    const column = (room.x - world * capture.worldWidth) / 512;
    const band = depthChunks.indexOf((room.y - offsetY) / 512);
    if (!capture.parallelWorlds.includes(world) || band < 0 || room.y - offsetY > 12000 ||
        column < startChunks[band] || column >= startChunks[band] + widthChunks[band]) continue;
    const at = room.x + ',' + room.y;
    placements.set(at, placements.has(at) ? null : room);
  }
  return placements;
}
export type BasinPlacements = ReturnType<typeof basinPlacements>;
