import type { GenerationResult, POI, PixelScene } from './telescope-adapter';
import { GENERATION_PAGE_STRIDE, PAGE_ITEMS, packGenerationPage, unpackGenerationPage, type GenerationPage, type SharedPOIPages } from './generation-page';
import { assignId } from './poi-ids';
import { ProjectedMembers } from './projected-members';
import { createGenerationCheckpoint } from './generation-task';

export type WorldPacket = {
  pw: number; count: number; pages: GenerationPage[]; pixelScenes: PixelScene[];
  snapshot?: MessagePort; ids?: (Uint8Array | undefined)[];
};
export type WorldInventory = Pick<GenerationResult, 'poisByPW' | 'pixelScenesByPW'> & {
  read: SharedPOIPages; snapshot?: import('./snapshot-inputs').SnapshotInputs;
};

/** Encode only after room/boss repairs have established the final link order.
 * Unusual records carry their original fields. Canonical mobs need no child
 * objects or link strings on the generating thread. */
export function encodeInventory(world: string, pois: POI[]) {
  const prefix = 'pw_' + world.replaceAll(',', '_');
  const pages: GenerationPage[] = [], transfer: ArrayBuffer[] = [];
  for (let offset = 0; offset < pois.length; offset += PAGE_ITEMS) {
    const rows = pois.slice(offset, offset + PAGE_ITEMS);
    const page = packGenerationPage(rows, world, offset, true);
    if (!Array.isArray(page)) {
      transfer.push(page.data.buffer as ArrayBuffer);
      if (page.children) transfer.push(page.children.buffer as ArrayBuffer);
    }
    // For an unpackable page (including an alias), stamp every original
    // record in place, with the same path used by cached and Daily maps.
    for (let i = 0; i < rows.length; ++i) {
      if (!Array.isArray(page) && page.data[GENERATION_PAGE_STRIDE * i]) continue;
      const poi = rows[i];
      if (poi.items instanceof ProjectedMembers) poi.items = poi.items.expand(poi.x, poi.y);
      assignId(poi, prefix, offset + i);
    }
    pages.push(page);
  }
  return { pages, transfer };
}

/** Materialize the public POI model once. Marker projection and persistence
 * retain the wire pages, so neither needs to re-inspect the object graph. */
export async function assembleInventory(packets: WorldPacket[], restore: (scenes: PixelScene[]) => void, signal?: AbortSignal): Promise<WorldInventory> {
  const poisByPW: GenerationResult['poisByPW'] = {}, pixelScenesByPW: GenerationResult['pixelScenesByPW'] = {};
  const pages = new Map<string, GenerationPage[]>();
  const checkpoint = createGenerationCheckpoint(signal);
  for (const packet of packets) {
    const { pw, count, pixelScenes } = packet, key = pw + ',0';
    if (pages.has(key) || !Number.isSafeInteger(count) || count < 0 ||
        !Array.isArray(packet.pages) || packet.pages.length !== Math.ceil(count / PAGE_ITEMS))
      throw new Error('Incomplete world inventory');
    pages.set(key, packet.pages);
    const pois: POI[] = [];
    for (let start = 0; start < count; start += PAGE_ITEMS) {
      const pause = checkpoint();
      if (pause) await pause;
      const page = packet.pages[start / PAGE_ITEMS];
      const decoded = unpackGenerationPage(page, key, start, Math.min(PAGE_ITEMS, count - start),
        undefined, packet.ids?.[start / PAGE_ITEMS]);
      if (!decoded) throw new Error('Invalid worker inventory page');
      pois.push(...decoded as POI[]);
    }
    poisByPW[key] = pois;
    restore(pixelScenes);
    pixelScenesByPW[key] = pixelScenes;
  }
  return { poisByPW, pixelScenesByPW, read: (world, start) => pages.get(world)![start / PAGE_ITEMS] };
}

export async function sendInventoryPages(inventory: WorldInventory, signal: AbortSignal,
  send?: (world: string, offset: number) => void) {
  if (!send) return;
  const checkpoint = createGenerationCheckpoint(signal);
  for (const [world, pois] of Object.entries(inventory.poisByPW)) {
    for (let i = 0; i < pois.length; i += PAGE_ITEMS) {
      const pause = checkpoint();
      if (pause) await pause;
      send(world, i);
    }
  }
}
