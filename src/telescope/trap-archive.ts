import archiveUrl from './legacy-traps.json?url';
import { loadOnce } from './load-once';

/** Coordinates are absolute entity anchors, including parallel worlds.
 * Masks are shared and read-only. Each bit marks air under a painted frame
 * pixel, in row-major order, low bit first. A known solid mount returns zeros. */
export type TrapArchive = (x: number, y: number) => Uint8Array | undefined;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createTrapReader(data: unknown) {
  if (!record(data) || !record(data.positions) || !Array.isArray(data.masks)) throw Error('Invalid trap archive');
  const { positions, masks } = data;
  for (const mask of masks) {
    if (typeof mask !== 'string' || !/^[A-Za-z0-9+/]{67}=$/.test(mask)) throw Error('Invalid 20x20 trap mask');
  }
  const decoded: Uint8Array[] = [];
  return (renderId: string): TrapArchive | undefined => {
    if (!Object.hasOwn(positions, renderId)) return;
    const index = positions[renderId];
    if (!record(index)) throw Error('Invalid trap index');
    return (x, y) => {
      const key = `${x},${y}`;
      if (!Object.hasOwn(index, key)) return;
      const id = index[key];
      if (typeof id !== 'number' || !Number.isInteger(id) || id < 0 || id >= masks.length)
        throw Error('Invalid trap mask index');
      return decoded[id] ??= Uint8Array.from(atob(masks[id]), c => c.charCodeAt(0));
    };
  };
}

// Older baked tiles lack the material field. Keep this dictionary out of
// executable bundles and share one fetch across all parallel worlds.
export const loadTrapArchive = loadOnce(async () => {
  const response = await fetch(archiveUrl, { redirect: 'error' });
  if (!response.ok) throw Error(`Trap archive unavailable (${response.status})`);
  return createTrapReader(await response.json());
});
