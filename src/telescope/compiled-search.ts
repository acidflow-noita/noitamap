import { GENERATION_PAGE_STRIDE, PAGE_ITEMS } from './generation-page';
import { createGenerationCheckpoint } from './generation-task';
import { appendWorldPOI, type WorldPOI } from './poi-inventory';
import type { WorldInventory } from './world-inventory';

export type CompiledLabels = { sources: readonly number[]; uniqueRepeats: boolean };

// Generated enemy children include world, parent row and child index in
// their link. Only an exceptional record using another row's namespace
// could shadow one. Preserve ordinary ID replacement in that case.
const childLink = /^d-d-pw_(-?\d+)_0_enemies_[^_]+_[^_]+_(\d+)_item_entity_/;

/** One pass over the validated scan packets. A positive tag guarantees
 * a plain enemy group and plain entity children. Keep all their individual
 * links and positions, but translate and index the label only at its first
 * occurrence. Custom placements use the normal projection, in place. */
export async function projectCompiledSearch(inventory: WorldInventory,
  name: (record: WorldPOI) => string, signal: AbortSignal) {
  const output: WorldPOI[] = [];
  const first = new Map<string, number>();
  const repeats: number[] = [];
  let uniqueRepeats = true;
  const checkpoint = createGenerationCheckpoint(signal);
  for (const [world, group] of Object.entries(inventory.poisByPW)) {
    if (!/^-?\d+,0$/.test(world)) uniqueRepeats = false;
    const pw = parseInt(world, 10);
    for (let start = 0; start < group.length; start += PAGE_ITEMS) {
      const pause = checkpoint();
      if (pause) await pause;
      const page = inventory.read(world, start);
      const data = Array.isArray(page) ? undefined : page.data;
      const end = Math.min(group.length, start + PAGE_ITEMS);
      for (let row = start; row < end; ++row) {
        const poi = group[row];
        if (data && data[(row - start) * GENERATION_PAGE_STRIDE] > 0) {
          for (const child of poi.items) {
            const entity = child.entity as string;
            const slot = first.get(entity);
            if (slot === undefined) first.set(entity, output.length);
            repeats.push(slot ?? -1);
            output.push({
              type: 'entity', entity, x: child.x, y: child.y, id: child.id, pw,
              parentType: poi.type, parentId: poi.id, biome: poi.biome,
              worldX: child.x, worldY: child.y, name: entity || 'entity',
            });
          }
        } else {
          appendWorldPOI(output, pw, poi);
          while (repeats.length < output.length) {
            const entry = output[repeats.length];
            const link = uniqueRepeats && entry.id && childLink.exec(entry.id);
            if (link && (link[1] + ',0' !== world || Number(link[2]) !== row)) uniqueRepeats = false;
            entry.name = name(entry);
            repeats.push(-1);
          }
        }
      }
    }
  }
  return { pois: output as (WorldPOI & { id: string })[], labels: { sources: repeats, uniqueRepeats } };
}
