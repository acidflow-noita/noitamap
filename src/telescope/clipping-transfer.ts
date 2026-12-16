import type { StaticTerrainMask } from './static-terrain-mask';
import type { TerrainViewportInputs } from './terrain-viewport-compositor';

type Planes = { rectangles: Float64Array; planes: Uint8Array[]; base?: number };
/** Only the persistent side worker owns this dictionary. Page keys are
 * immutable plane identities. Worker restart always creates a new sender. */
export class ClipPlanes {
  ids = new WeakMap<Uint8Array, number>();
  count = 0;
  bytes = 0;
  reset() {
    this.ids = new WeakMap();
    this.count = this.bytes = 0;
  }
}
export type ClipInputs = Omit<TerrainViewportInputs, 'masks'> & { masks: StaticTerrainMask[] | Planes };

/** Many scene instances share a pair of small views into a much larger
 * archive. Transfer only their actual bytes. The page keeps the original
 * masks for liquid queries, drawing and later seeds. */
export function packClipInputs(inputs: TerrainViewportInputs, cache?: ClipPlanes): { inputs: ClipInputs; transfer: Transferable[] } {
  const masks = inputs.masks;
  if (!masks?.length) return { inputs, transfer: [] };
  const base = cache?.count ?? 0;
  const rectangles = new Float64Array(6 * masks.length);
  const ids = new Map<Uint8Array, number>();
  let size = 0;
  function index(view?: Uint8Array) {
    if (!view) return -1;
    const found = cache?.ids.get(view) ?? ids.get(view);
    if (found !== undefined) return found;
    const id = base + ids.size;
    ids.set(view, id);
    size += Math.ceil(view.byteLength / 4) * 4;
    return id;
  }
  let at = 0;
  for (const mask of masks) {
    rectangles[at++] = mask.x;
    rectangles[at++] = mask.y;
    rectangles[at++] = mask.width;
    rectangles[at++] = mask.height;
    rectangles[at++] = index(mask.bits);
    rectangles[at++] = index(mask.airBits);
  }
  // Bound retained bytes, including views that share a larger transfer.
  // A reset resends all used planes and discards the old worker history.
  if (cache && (cache.bytes + size > 16 * 1024 * 1024 || base + ids.size > 2048)) {
    cache.reset();
    if (base) return packClipInputs(inputs, cache);
    return packClipInputs(inputs);
  }
  const buffer = new ArrayBuffer(size), planes: Uint8Array[] = [];
  let offset = 0;
  for (const source of ids.keys()) {
    const view = new Uint8Array(buffer, offset, source.byteLength);
    view.set(source);
    planes.push(view);
    offset += Math.ceil(source.byteLength / 4) * 4;
  }
  if (cache) {
    for (const [view, id] of ids) cache.ids.set(view, id);
    cache.count += ids.size;
    cache.bytes += size;
  }
  return { inputs: { ...inputs, masks: { rectangles, planes, ...(cache && { base }) } },
    transfer: size ? [rectangles.buffer, buffer] : [rectangles.buffer] };
}

/** Resolve a packet exactly once. A native packing failure can then use
 * the same complete planes without appending to the dictionary twice. */
export function resolveClipInputs(inputs: ClipInputs, resident?: Uint8Array[]): ClipInputs {
  if (Array.isArray(inputs.masks) || inputs.masks.base === undefined) return inputs;
  const { rectangles, base, planes } = inputs.masks;
  if (!resident) throw new Error('Missing clipping mask cache');
  if (!base) resident.length = 0;
  if (base !== resident.length) throw new Error('Stale clipping mask cache');
  for (const plane of planes) resident.push(plane);
  return { ...inputs, masks: { rectangles, planes: resident } };
}

export function unpackClipInputs(inputs: ClipInputs, resident?: Uint8Array[]): TerrainViewportInputs {
  const packet = resolveClipInputs(inputs, resident);
  if (Array.isArray(packet.masks)) return packet as TerrainViewportInputs;
  const { rectangles, planes } = packet.masks;
  const masks: StaticTerrainMask[] = [];
  for (let i = 0; i < rectangles.length; i += 6) masks.push({
    x: rectangles[i], y: rectangles[i + 1], width: rectangles[i + 2], height: rectangles[i + 3],
    bits: planes[rectangles[i + 4]], airBits: planes[rectangles[i + 5]],
  });
  return { ...inputs, masks };
}
