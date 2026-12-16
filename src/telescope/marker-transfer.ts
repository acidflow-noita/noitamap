import { packGenerationPage, unpackGenerationPage, type GenerationPage } from './generation-page';
import { packMarkerBatch, unpackMarkerBatch, type MarkerBatch } from './marker-projection';
import type { POI } from './telescope-adapter';

type PackedPage = Exclude<GenerationPage, unknown[]>;
export type MarkerTransfer = MarkerBatch | { page: PackedPage; length: number };

/** The ID-bearing spawns from live maps include canonical parent and child
 * IDs. Reuse the lossless generation codec so workers can reproduce those
 * IDs without cloning thousands of extra strings. Older untagged spawns
 * still use the compact projection-only format. */
export function markerTransfer(pois: POI[], world: string, offset: number): MarkerTransfer {
  const page = packGenerationPage(pois, world, offset);
  if (!Array.isArray(page)) return { page, length: pois.length };
  return packMarkerBatch(pois);
}

export function markerBuffers(value: MarkerTransfer): ArrayBuffer[] {
  if (Array.isArray(value)) return [];
  if ('page' in value) {
    const buffers = [value.page.data.buffer as ArrayBuffer];
    if (value.page.children) buffers.push(value.page.children.buffer as ArrayBuffer);
    return buffers;
  }
  return [value.rows.buffer as ArrayBuffer];
}

export function readMarkerTransfer(value: MarkerTransfer, world: string, offset: number, keepPacked?: (entity: string) => boolean) {
  if (Array.isArray(value) || !('page' in value)) return unpackMarkerBatch(value);
  const pois = unpackGenerationPage(value.page, world, offset, value.length, keepPacked);
  if (!pois) throw new Error('Invalid marker transfer');
  return pois as POI[];
}
