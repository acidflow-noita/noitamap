import { decodePngToRgba } from './png-decode';

type Placement = { key: string; x: number; y: number };
const RIGHT = 'temple/altar_right';
const CASTLE = 'temple/altar_right_snowcastle';
const EXTRA = 'temple/altar_right_extra';
export const templeExitMask = { key: EXTRA, width: 512, height: 38 } as const;
const CHUNK = 512;
const ROOM_OFFSET = -40 + 300;
const ROOM_HEIGHT = 282;

/** Project only the captured material masks. Telescope's placement records
 * also anchor crystal markers and must keep their existing coordinates.
 * data/scripts/biomes/temple_altar*.lua place the lower rooms at y-40+300.
 * Both right and right_snowcave use altar_right followed by an extra FORCE
 * AIR strip. Only right_snowcastle uses the shorter exit. */
export function templeMaskPlacements(
  scenes: readonly Placement[], pixels: Uint32Array, worldSize: number,
): Placement[] {
  const result: Placement[] = [];
  const extensions = new Set<string>();
  for (const scene of scenes) {
    const { key, x, y } = scene;
    if (key === EXTRA) {
      const id = x + ',' + y;
      if (!extensions.has(id)) result.push(scene);
      extensions.add(id);
      continue;
    }
    const right = key === RIGHT || key === CASTLE;
    if ((!right && key !== 'temple/altar' && key !== 'temple/altar_left') || x % CHUNK !== 0) {
      result.push(scene);
      continue;
    }
    const row = Math.floor(y / CHUNK);
    const column = (x / CHUNK + worldSize / 2) % worldSize;
    const color = pixels[(row + 14) * worldSize + (column < 0 ? column + worldSize : column)] & 0xffffff;
    const offset = y - row * CHUNK;
    if ((offset !== 256 && offset !== ROOM_OFFSET) ||
        (right ? color !== 0x93cb4e && color !== 0x93cb4f && color !== 0x93cb5a
          : color !== (key === 'temple/altar' ? 0x93cb4c : 0x93cb4d))) {
      result.push(scene);
      continue;
    }
    const top = row * CHUNK + ROOM_OFFSET;
    const room = right ? (color === 0x93cb5a ? CASTLE : RIGHT) : key;
    result.push({ key: room, x, y: top });
    if (room === RIGHT) {
      const id = x + ',' + (top + ROOM_HEIGHT);
      if (!extensions.has(id)) result.push({ key: EXTRA, x, y: top + ROOM_HEIGHT });
      extensions.add(id);
    }
  }
  return result;
}

let extension: Promise<{ width: number; height: number; imgElement: Uint8ClampedArray }> | undefined;

/** The extra image is in the game's main archive, outside both Telescope
 * scene catalogs. Share the decoded view so the mask cache sees it once. */
export function loadTempleMaskPixels(key: string) {
  if (key !== EXTRA) return undefined;
  return extension ??= (async () => {
    const { getDataZip } = await import('../data-archive');
    const file = (await getDataZip('render'))?.file('data/biome_impl/temple/altar_right_extra.png');
    if (!file) throw new Error('Missing Holy Mountain exit mask');
    const { width, height, data } = decodePngToRgba(await file.async('arraybuffer'));
    if (width !== templeExitMask.width || height !== templeExitMask.height)
      throw new Error('Review changed Holy Mountain exit dimensions');
    return { width, height, imgElement: data };
  })().catch(error => { extension = undefined; throw error; });
}
