import type { StaticTerrainMask } from './static-terrain-mask';
import type { TerrainViewportInputs } from './terrain-viewport-compositor';

type Planes = { rectangles: Float64Array; planes: Uint8Array[] };
type ClipInputs = Omit<TerrainViewportInputs, 'masks'> & { masks: StaticTerrainMask[] | Planes };

/** Many scene instances share a pair of small views into a much larger
 * archive. Transfer only their actual bytes. The page keeps the original
 * masks for liquid queries, drawing and later seeds. */
export function packClipInputs(inputs: TerrainViewportInputs): { inputs: ClipInputs; transfer: Transferable[] } {
  const masks = inputs.masks;
  if (!masks?.length) return { inputs, transfer: [] };
  const rectangles = new Float64Array(6 * masks.length);
  const ids = new Map<Uint8Array, number>();
  let size = 0;
  function index(view?: Uint8Array) {
    if (!view) return -1;
    const found = ids.get(view);
    if (found !== undefined) return found;
    const id = ids.size;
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
  const buffer = new ArrayBuffer(size), planes: Uint8Array[] = [];
  let offset = 0;
  for (const source of ids.keys()) {
    const view = new Uint8Array(buffer, offset, source.byteLength);
    view.set(source);
    planes.push(view);
    offset += Math.ceil(source.byteLength / 4) * 4;
  }
  return { inputs: { ...inputs, masks: { rectangles, planes } }, transfer: [rectangles.buffer, buffer] };
}

export function unpackClipInputs(inputs: ClipInputs): TerrainViewportInputs {
  if (Array.isArray(inputs.masks)) return inputs as TerrainViewportInputs;
  const { rectangles, planes } = inputs.masks;
  const masks: StaticTerrainMask[] = [];
  for (let i = 0; i < rectangles.length; i += 6) masks.push({
    x: rectangles[i], y: rectangles[i + 1], width: rectangles[i + 2], height: rectangles[i + 3],
    bits: planes[rectangles[i + 4]], airBits: planes[rectangles[i + 5]],
  });
  return { ...inputs, masks };
}
