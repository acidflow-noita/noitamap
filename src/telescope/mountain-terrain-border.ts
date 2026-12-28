import { createGenerationCheckpoint } from './generation-task';
import { WORLD_TOP, type TerrainOwnership } from './terrain-metadata';
import type { SceneEdgeWorld } from './scene-material-edges';
import type { createStaticTerrainMask } from './static-terrain-mask';
import { compositeTerrain, loadTerrainBackgrounds, textureColor } from './terrain-backgrounds';
import { writeRGBA } from './terrain-scenes';
import { prepareWorldKernel } from './world-kernel';
import { readWorldParts, saveWorldParts } from './prepared-world-cache';

type Bounds = { left: number; top: number; right: number; bottom: number };
type Patch = { x: number; y: number; bitmap?: ImageBitmap; pending?: Promise<void> };
type BorderCache = { world: string; prefix: string; restore: boolean };
const patchKey = (p: Patch) => p.x + ',' + p.y;

// A patch only has pixels in its outer 42 rows/columns. Store the final
// post-mask colors verbatim, without a lossy image encode or a 1 MiB copy.
function pack(data: ImageData, positions?: Uint32Array) {
  const pixels = new Uint32Array(data.data.buffer);
  // The native list contains every candidate once in raster order.
  // Protected artwork can only clear these pixels after painting.
  const length = positions?.length ?? pixels.length;
  const offset = (i: number) => positions ? positions[i] & 0x3ffff : i;
  let count = 0;
  for (let i = 0; i < length; i++) if (pixels[offset(i)]) count++;
  const packed = new Uint32Array(count * 2);
  for (let i = 0, j = 0; i < length; i++) {
    const at = offset(i);
    if (!pixels[at]) continue;
    packed[j++] = at;
    packed[j++] = pixels[at];
  }
  return packed;
}

function unpack(packed: Uint32Array) {
  if (!(packed instanceof Uint32Array) || packed.length % 2 || packed.length > 2 * (512 * 512 - 429 * 429)) return;
  const data = new ImageData(512, 512), pixels = new Uint32Array(data.data.buffer);
  for (let i = 0; i < packed.length; i += 2) {
    if (packed[i] >= pixels.length || (i && packed[i] <= packed[i - 2])) return;
    pixels[packed[i]] = packed[i + 1];
  }
  return data;
}

/** The fast viewer draws its generated terrain and its biome backgrounds in
 * separate rectangular layers. Restore both in the narrow native Mines border
 * between those layers and the authored scene artwork. */
export function createMountainTerrainBorders(owner: TerrainOwnership, worlds: number[],
  world: () => Promise<SceneEdgeWorld>, protectedArt: () => Promise<ReturnType<typeof createStaticTerrainMask>>,
  redraw: () => void,
  sample?: (field: SceneEdgeWorld, x: number, y: number, cells: Uint32Array) => Promise<Int32Array | undefined>,
  cache?: BorderCache) {
  const patches: Patch[] = [];
  for (const cell of owner.mountainStubs ?? []) for (const pw of worlds) {
    patches.push({ x: ((cell % owner.width) + pw * owner.width) * 512 - owner.width * 256,
      y: Math.floor(cell / owner.width) * 512 + WORLD_TOP });
  }
  // All neighboring worlds share one read. The existing world key and
  // scene filter identify the source, including which art was protected.
  const saved = cache?.restore && patches.length
    ? readWorldParts<Uint32Array>(cache.world, cache.prefix, patches.map(patchKey)) : undefined;
  let fresh = new Map<string, Uint32Array>();
  function save(patch: Patch, data: ImageData, positions?: Uint32Array) {
    if (!cache || typeof indexedDB === 'undefined') return;
    fresh.set(patchKey(patch), pack(data, positions));
    // Group simultaneously visible patches into one background write.
    if (fresh.size === 1) void Promise.allSettled(patches.map(p => p.pending)).then(() => {
      void saveWorldParts(cache.world, cache.prefix, fresh);
      fresh = new Map();
    });
  }
  if (!saved && patches.length && owner.mountainEdges) void prepareWorldKernel();
  let disposed = false, revision = 0;
  // During wide navigation the border remains below the GPU scene layer.
  // Reduce it with the stationary painter's nearest samples, then copy 1:1.
  // A 512px patch at 0.15× fits in 80px including both fractional edges.
  type Upload = (border: OffscreenCanvasRenderingContext2D | undefined, left: number, top: number) => void;
  let reduced: OffscreenCanvasRenderingContext2D | null | undefined;
  function paint(ctx: CanvasRenderingContext2D, image: ImageBitmap, x: number, y: number, upload?: Upload) {
    const m = ctx.getTransform();
    const original = () => { upload?.(undefined, 0, 0); ctx.drawImage(image, x, y); };
    if (typeof OffscreenCanvas === 'undefined' || m.b || m.c || m.a <= 0 || m.d <= 0 || Math.max(m.a, m.d) > .15)
      return original();
    if (reduced === undefined) reduced = new OffscreenCanvas(80, 80).getContext('2d', { willReadFrequently: true });
    if (!reduced || reduced.isContextLost?.()) return original();
    const left = Math.floor(x * m.a + m.e) - 1, top = Math.floor(y * m.d + m.f) - 1;
    reduced.resetTransform();
    reduced.clearRect(0, 0, 80, 80);
    reduced.imageSmoothingEnabled = false;
    reduced.setTransform(m.a, 0, 0, m.d, m.e - left, m.f - top);
    reduced.drawImage(image, x, y);
    if (upload) return upload(reduced, left, top);
    ctx.save();
    try { ctx.resetTransform(); ctx.drawImage(reduced.canvas, left, top); }
    finally { ctx.restore(); }
  }
  const resources = async () => {
    const [{ initMaterialAtlas }, { terrainMaterialColors }, backgrounds] = await Promise.all([
      import('./terrain-material-atlas'), import('./terrain-material-colors'),
      loadTerrainBackgrounds(['coalmine', 'coalmine_alt']),
    ]);
    const atlas = await initMaterialAtlas();
    return { color: terrainMaterialColors(atlas), backgrounds: owner.names.map(name => backgrounds.get(name)) };
  };
  let ready: ReturnType<typeof resources> | undefined;
  async function publish(patch: Patch, data: ImageData, field?: SceneEdgeWorld) {
    const bitmap = await createImageBitmap(data);
    if (disposed || (field && !field.current())) bitmap.close();
    else { patch.bitmap = bitmap; revision++; redraw(); }
  }
  async function render(patch: Patch) {
    if (saved) {
      const key = patchKey(patch), hits = await saved;
      if (disposed) return;
      const packed = hits.get(key);
      hits.delete(key);
      const data = packed && unpack(packed);
      if (data) return publish(patch, data);
      if (owner.mountainEdges) void prepareWorldKernel();
    }
    // Material IDs need the Wang field alone. Let the workers sample them
    // while the captured-art masks and color textures finish loading.
    const [geometry, protect, { color, backgrounds }] = await Promise.all([
      world().then(async field => {
        if (disposed || !field.current()) return;
        const positions = owner.mountainEdges?.(patch.x, patch.y);
        const ids = positions?.length && sample ? await sample(field, patch.x, patch.y, positions) : undefined;
        return { field, positions, ids };
      }),
      protectedArt(), ready ??= resources(),
    ]);
    if (!geometry || disposed || !geometry.field.current()) return;
    const { field, positions, ids } = geometry;
    const data = new ImageData(512, 512), checkpoint = createGenerationCheckpoint();
    const paintCell = (offset: number, id: number, sampled?: number) => {
      const x = patch.x + (offset & 511), y = patch.y + (offset >>> 9);
      const material = sampled ?? field.materialAt(x, y);
      if (material < 0) return;
      let rgba = material ? color(material, x, y) : 0;
      const background = backgrounds[id];
      if (background && (rgba >>> 24) !== 255) {
        const back = textureColor(background, x + owner.width * 256, y - WORLD_TOP);
        rgba = material ? compositeTerrain(rgba, back) : back;
      }
      writeRGBA(data.data, offset * 4, rgba);
    };
    if (positions) {
      for (let i = 0; i < positions.length;) {
        if (disposed || !field.current()) return;
        const end = Math.min(i + 256, positions.length);
        for (; i < end; i++) paintCell(positions[i] & 0x3ffff, positions[i] >>> 18, ids?.[i]);
        const pause = checkpoint(); if (pause) await pause;
      }
    } else {
      for (let row = 0; row < 512; row++) {
        if (disposed || !field.current()) return;
        for (let col = 0; col < 512; col++) {
          if (row >= 42 && row <= 470 && col >= 42 && col <= 470) { col = 470; continue; }
          const id = owner.at(patch.x + col, patch.y + row);
          if (id >= 0) paintCell(row * 512 + col, id);
        }
        const pause = checkpoint(); if (pause) await pause;
      }
    }
    protect.clear(data.data, patch.x, patch.y, 512, 512, 'both');
    if (disposed || !field.current()) return;
    save(patch, data, positions);
    return publish(patch, data, field);
  }
  const overlaps = (p: Patch, a: Bounds) => p.x < a.right && p.x + 512 > a.left && p.y < a.bottom && p.y + 512 > a.top;
  function load(patch: Patch) {
    return patch.pending ??= render(patch).catch(error => {
      patch.pending = undefined;
      ready = undefined;
      // An ordinary redraw can now retry this patch.
      revision++;
      throw error;
    });
  }
  return {
    get revision() { return revision; },
    prepare(area: Bounds) {
      for (const patch of patches) if (!patch.pending && overlaps(patch, area))
        void load(patch).catch(() => {}); // The viewport can retry a failed read.
    },
    regions: patches.map(({ x, y }) => ({ left: x, top: y, right: x + 512, bottom: y + 512 })),
    contains(area: Bounds) { return patches.some(p => overlaps(p, area)); },
    ready(area: Bounds) { return patches.every(p => p.bitmap || !overlaps(p, area)); },
    viewport(ctx: CanvasRenderingContext2D, area: Bounds, ox: number, oy: number, upload?: Upload) {
      for (const patch of patches) {
        if (!overlaps(patch, area)) continue;
        if (patch.bitmap) paint(ctx, patch.bitmap, patch.x - ox, patch.y - oy, upload);
        else if (!patch.pending) void load(patch).catch(error => { if (!disposed) console.warn('[Terrain] Mountain border unavailable', error); });
      }
    },
    async tile(ctx: CanvasRenderingContext2D, area: Bounds, ox: number, oy: number, wanted: () => boolean) {
      for (const patch of patches) {
        if (!overlaps(patch, area)) continue;
        if (disposed || !wanted()) return;
        await load(patch);
        if (patch.bitmap && wanted()) ctx.drawImage(patch.bitmap, patch.x - ox, patch.y - oy);
      }
    },
    dispose() { disposed = true; reduced = undefined; patches.forEach(p => p.bitmap?.close()); },
  };
}
