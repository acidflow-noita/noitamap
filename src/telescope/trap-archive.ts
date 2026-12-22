import archive from './legacy-traps.json';

/** Coordinates are absolute entity anchors, including parallel worlds.
 * Masks are shared and read-only. Each bit marks air under a painted frame
 * pixel, in row-major order, low bit first. A known solid mount returns zeros. */
export type TrapArchive = (x: number, y: number) => Uint8Array | undefined;

const positions: Record<string, Record<string, number>> = archive.positions;
const decoded: Uint8Array[] = [];

/** Load this module only for archived tiles. The original material field is
 * unavailable there, and a transparent tile pixel alone need not be air. */
export function readTrapArchive(renderId: string): TrapArchive | undefined {
  if (!Object.hasOwn(positions, renderId)) return;
  const index = positions[renderId];
  return (x, y) => {
    const id = index[`${x},${y}`];
    if (id === undefined) return;
    return decoded[id] ??= Uint8Array.from(atob(archive.masks[id]), c => c.charCodeAt(0));
  };
}
