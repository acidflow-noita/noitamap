import type Flatbush from 'flatbush';

/** Flatbush assigns consecutive IDs in the layer's original paint order.
 * Keep each partial query's exact intersections, including touching edges.
 * Only the painter reorders the hits. Interaction queries keep spatial order. */
export function createPaintOrder(index: Flatbush) {
  const words = Math.ceil(index.numItems / 32);
  let bits: Uint32Array | undefined;
  let all: number[] | undefined;

  return (left: number, top: number, right: number, bottom: number): readonly number[] => {
    if (left <= index.minX && top <= index.minY && right >= index.maxX && bottom >= index.maxY) {
      return all ??= Array.from({ length: index.numItems }, (_, id) => id);
    }

    const hits = index.search(left, top, right, bottom);
    // A few near-camera hits cost less to sort than scanning every bitset word.
    if (hits.length < 128 || hits.length * 4 < words) return hits.sort((a, b) => a - b);

    // Set membership once (5 KiB for 40k markers), then enumerate set bits
    // in ascending order. Reuse the query array and clear scratch as we go.
    bits ??= new Uint32Array(words);
    for (const id of hits) bits[id >>> 5] |= 1 << (id & 31);
    let next = 0;
    for (let i = 0; i < bits.length; i++) {
      let word = bits[i];
      if (!word) continue;
      bits[i] = 0;
      while (word) {
        hits[next++] = i * 32 + 31 - Math.clz32(word & -word);
        word &= word - 1;
      }
    }
    return hits;
  };
}
