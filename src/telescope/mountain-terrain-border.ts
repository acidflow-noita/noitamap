import { createGenerationCheckpoint } from './generation-task';
import { WORLD_TOP, type TerrainOwnership } from './terrain-metadata';
import type { SceneEdgeWorld } from './scene-material-edges';
import type { createStaticTerrainMask } from './static-terrain-mask';
import { compositeTerrain, loadTerrainBackgrounds, textureColor } from './terrain-backgrounds';
import { writeRGBA } from './terrain-scenes';

type Bounds = { left: number; top: number; right: number; bottom: number };
type Patch = { x: number; y: number; bitmap?: ImageBitmap; pending?: Promise<void> };

/** The fast viewer draws its generated terrain and its biome backgrounds in
 * separate rectangular layers. Restore both in the narrow native Mines border
 * between those layers and the authored scene artwork. */
export function createMountainTerrainBorders(owner: TerrainOwnership, worlds: number[],
  world: () => Promise<SceneEdgeWorld>, protectedArt: () => Promise<ReturnType<typeof createStaticTerrainMask>>,
  redraw: () => void) {
  const patches: Patch[] = [];
  for (const cell of owner.mountainStubs ?? []) for (const pw of worlds) {
    patches.push({ x: ((cell % owner.width) + pw * owner.width) * 512 - owner.width * 256,
      y: Math.floor(cell / owner.width) * 512 + WORLD_TOP });
  }
  let disposed = false;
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
      import('noita-telescope-full-pixels/gl/material_atlas.js'), import('./terrain-material-colors'),
      loadTerrainBackgrounds(['coalmine', 'coalmine_alt']),
    ]);
    const atlas = await initMaterialAtlas();
    return { color: terrainMaterialColors(atlas), backgrounds };
  };
  let ready: ReturnType<typeof resources> | undefined;
  async function render(patch: Patch) {
    const [field, protect, { color, backgrounds }] = await Promise.all([world(), protectedArt(), ready ??= resources()]);
    const data = new ImageData(512, 512), checkpoint = createGenerationCheckpoint();
    for (let row = 0; row < 512; row++) {
      if (disposed || !field.current()) return;
      for (let col = 0; col < 512; col++) {
        // A different biome cannot own the interior of a chunk.
        if (row >= 42 && row <= 470 && col >= 42 && col <= 470) continue;
        const x = patch.x + col, y = patch.y + row;
        const id = owner.at(x, y);
        if (id < 0) continue;
        const material = field.materialAt(x, y);
        if (material < 0) continue;
        const background = backgrounds.get(owner.names[id]);
        const back = background ? textureColor(background, x + owner.width * 256, y - WORLD_TOP) : 0;
        writeRGBA(data.data, (row * 512 + col) * 4, material ? compositeTerrain(color(material, x, y), back) : back);
      }
      const pause = checkpoint(); if (pause) await pause;
    }
    protect.clear(data.data, patch.x, patch.y, 512, 512, true);
    protect.clear(data.data, patch.x, patch.y, 512, 512);
    const bitmap = await createImageBitmap(data);
    if (disposed || !field.current()) bitmap.close();
    else { patch.bitmap = bitmap; redraw(); }
  }
  const overlaps = (p: Patch, a: Bounds) => p.x < a.right && p.x + 512 > a.left && p.y < a.bottom && p.y + 512 > a.top;
  function load(patch: Patch) {
    return patch.pending ??= render(patch).catch(error => { patch.pending = undefined; ready = undefined; throw error; });
  }
  return {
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
