import { placementMasks } from './lukki-scenes';
import { isSkyOrHellRoom } from './terrain-metadata';
import type { GenerationResult, PixelScene, TileLayer } from './telescope-adapter';
import type { StaticTerrainMask } from './static-terrain-mask';
import type { MarkerItem } from './marker-projection';
import { savedSpellFloor } from './spell-records';

export type SpellGrid = {
  worldSize: number;
  pixels: Uint32Array;
  layers: { biomeName: string; buffer: Uint8Array; width: number; mapH: number;
    minX: number; minY: number; validChunks: Set<string> }[];
};
export type SpellInput = { grid: SpellGrid } |
  { saved?: Record<number, string>; archives?: Record<number, string>; worldSize: number };

export function spellInput(result: GenerationResult): SpellInput | undefined {
  if (result.spellLandings || result.bakedSpellRenderIds)
    return { saved: result.spellLandings, archives: result.bakedSpellRenderIds, worldSize: result.worldSize };
  const { worldSize, tileLayers } = result, pixels = result.biomeData?.pixels;
  if (!tileLayers?.length || !pixels || pixels.length !== worldSize * 48) return;
  // The top and bottom rows define the vertical worlds. Send just the
  // underlying regions in those bands, with neighbours at chunk seams.
  // The worker message shares these buffers with traps and spiders.
  const active = new Uint8Array(worldSize);
  for (let i = 0; i < worldSize; ++i) {
    const up = pixels[i] & 0xffffff, down = pixels[i + worldSize * 47] & 0xffffff;
    if (up !== 0xd3e6f0 && down !== 0x3c0f0a) continue;
    active[i] = active[(i + 1) % worldSize] = active[(i + worldSize - 1) % worldSize] = 1;
  }
  const layers: SpellGrid['layers'] = [];
  for (const layer of tileLayers) {
    const { biomeName, buffer, width, mapH, minX, minY, chunkBasePos } =
      layer as TileLayer & SpellGrid['layers'][number] & { chunkBasePos?: { x: number; y: number } };
    if (!buffer || !mapH) continue;
    let { validChunks } = layer as TileLayer & SpellGrid['layers'][number];
    // Repeated temple layouts claim a rectangle rather than a chunk set.
    if (!validChunks) {
      validChunks = new Set();
      const left = chunkBasePos?.x ?? minX, top = chunkBasePos?.y ?? minY;
      for (let y = top; y < top + Math.ceil(layer.h / 512); y++)
        for (let x = left; x < left + Math.ceil(layer.w / 512); x++) validChunks.add(x + ',' + y);
    }
    for (const pair of validChunks) {
      if (!active[parseInt(pair, 10)]) continue;
      layers.push({ biomeName, buffer, width, mapH, minX, minY, validChunks });
      break;
    }
  }
  if (layers.length) return { grid: { worldSize, pixels, layers } };
}

export type Floor = (x: number, y: number) => number;
export async function prepareSpellFloor(input: SpellInput) {
  if ('grid' in input) {
    const { spellTerrain } = await import('./spell-terrain');
    return (rooms?: StaticTerrainMask[]) => spellTerrain(input.grid, rooms);
  }
  const saved: Record<number, string> = {};
  if (input.archives) {
    const { default: archive } = await import('./legacy-spell-landings.json');
    for (const [key, id] of Object.entries(input.archives)) {
      if (!Object.hasOwn(archive, id)) continue;
      const positions: Record<number, string> = archive[id as keyof typeof archive];
      if (positions[+key]) saved[+key] = positions[+key];
    }
  }
  const floor = savedSpellFloor(Object.assign(saved, input.saved), input.worldSize);
  return () => floor;
}

/** Only projected loose cards carry spellSpawnY. The inventory still owns
 * the original roll and ID. Reapply from the spawn, never from the last pose. */
export function settleCard(item: MarkerItem, floor: Floor) {
  const y = floor(item.osdX, item.poi.spellSpawnY);
  const shift = y - item.osdY;
  item.osdY = item.poi.y = y;
  return shift;
}

export function spellRooms(result: GenerationResult, input?: SpellInput) {
  if (!input || !('grid' in input)) return;
  const scenes: PixelScene[] = [], keys = new Set<string>();
  for (const group of Object.values(result.pixelScenesByPW ?? {})) for (const scene of group) {
    if (!isSkyOrHellRoom(scene.key) && scene.key !== 'general/the_end_shop') continue;
    keys.add(scene.key);
    scenes.push(scene);
  }
  return placementMasks(scenes, keys);
}
