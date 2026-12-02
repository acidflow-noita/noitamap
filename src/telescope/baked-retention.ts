import { bakedImages, downloadBakedIndex, type BakedTileIndex } from './baked-tile-cache';
import { bakedTileLayout, hexDigest } from './baked-tile-index';

export interface PublishedPair {
  group: 'regular' | 'ng1';
  checked: number;
  slots: { seed: number; indices: BakedTileIndex[] }[];
}

/** Runs off the viewer thread. Only read reference lists when a visited third
 * seed has content which might also belong to either current publication. */
export async function retainPublishedBakes(pair: PublishedPair) {
  if (pair.slots.length !== 2 || pair.slots[0].seed === pair.slots[1].seed ||
    pair.slots.some(slot => !Number.isSafeInteger(slot.seed) || slot.seed < 1 || slot.seed > 0xffffffff)) return false;
  const owners = pair.slots.map(slot => pair.group + ':' + slot.seed);
  const candidates = await bakedImages.retirementCandidates(pair.group, owners);
  const reused = new Map<string, string[]>();
  const hashes = [...candidates].filter(key => key.startsWith('webp/'));
  if (hashes.length) {
    // Compare four bytes first, so a full-map index does not allocate a hex
    // string for every unvisited tile on mobile.
    const prefixes = new Set(hashes.map(key => parseInt(key.slice(5, 13), 16)));
    for (const [i, slot] of pair.slots.entries()) {
      for (const index of slot.indices) {
        const count = bakedTileLayout(index.width, index.height, index.tileSize).count;
        const key = 'index/' + index.sha256;
        const saved = await bakedImages.get(key, owners[i]);
        const bytes = saved?.blob.size === count * 32 ? new Uint8Array(await saved.blob.arrayBuffer())
          : await downloadBakedIndex(index, count, owners[i], true);
        // Retry later if publication is in flight or the device is offline.
        if (!bytes) return false;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let pos = 0; pos < bytes.length; pos += 32) {
          if (!prefixes.has(view.getUint32(pos))) continue;
          const content = 'webp/' + hexDigest(bytes.subarray(pos, pos + 32));
          if (!candidates.has(content)) continue;
          const refs = reused.get(content) ?? [];
          if (!refs.includes(owners[i])) refs.push(owners[i]);
          reused.set(content, refs);
        }
      }
    }
  }
  await bakedImages.retain(pair.group, owners, pair.checked, reused);
  return true;
}
