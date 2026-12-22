import { createGenerationCheckpoint, yieldMapTask } from './generation-task';
import { PAGE_ITEMS } from './generation-page';
import type { GenerationResult, POI } from './telescope-adapter';

export function assignId(poi: POI, prefix: string, index: number) {
  if (!poi.id) {
    const type = poi.type || 'unknown';
    // Corrected positions can still be addressed by pre-existing shared links.
    const origin = poi.linkPosition ?? poi;
    const x = Math.round(origin.x || 0), y = Math.round(origin.y || 0);
    poi.id = `d-${prefix}_${type}_${x}_${y}_${index}`;
  }
  const items = poi.items;
  if (!Array.isArray(items)) return;
  let childPrefix: string | undefined;
  for (let i = 0; i < items.length; i++) {
    const child = items[i];
    // Saved groups usually have IDs already. Descend through named
    // containers because some old records lack IDs on nested rewards.
    if (!child || (child.id && !Array.isArray(child.items))) continue;
    assignId(child, childPrefix ??= `${poi.id}_item`, i);
  }
}

/** Shared map links include the plane and every original array index. Use
 * the same path for generated, cached, published and alternate unlock views. */
export async function assignPoiIds(worlds: GenerationResult['poisByPW'], signal: AbortSignal,
  pageReady?: (world: string, offset: number) => void) {
  const checkpoint = createGenerationCheckpoint(signal, yieldMapTask);
  for (const [world, pois] of Object.entries(worlds)) {
    const prefix = `pw_${world.replace(/,/g, '_')}`;
    for (let i = 0; i < pois.length; i++) {
      // Sample the task budget per small group, not once per marker.
      if ((i & 63) === 0) {
        const pause = checkpoint();
        if (pause) {
          await pause;
          signal.throwIfAborted();
        }
      }
      assignId(pois[i], prefix, i);
      // A reader may only see a complete page, including IDs on nested loot.
      if (pageReady && ((i + 1) % PAGE_ITEMS === 0 || i + 1 === pois.length))
        pageReady(world, i - i % PAGE_ITEMS);
    }
  }
}
