import { createGenerationCheckpoint } from './generation-task';
import { WORLD_TOP, type TerrainOwnership } from './terrain-policy';
import type { SceneEdgeWorld } from './scene-material-edges';
import type { createStaticTerrainMask } from './static-terrain-mask';
import { compositeTerrain, loadTerrainBackgrounds, textureColor } from './terrain-backgrounds';
import { writeRGBA } from './terrain-scenes';

type Bounds = { left: number; top: number; right: number; bottom: number };
type Patch = { x: number; y: number; bitmap?: ImageBitmap; pending?: Promise<void>; unavailable?: boolean };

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
  const resources = async () => {
    const [{ initMaterialAtlas }, { terrainMaterialColors }, backgrounds] = await Promise.all([
      import('noita-telescope-full-pixels/gl/material_atlas.js'), import('./terrain-composition'),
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
    viewport(ctx: CanvasRenderingContext2D, area: Bounds, ox: number, oy: number) {
      let complete = true;
      for (const patch of patches) {
        if (!overlaps(patch, area) || patch.unavailable) continue;
        if (patch.bitmap) ctx.drawImage(patch.bitmap, patch.x - ox, patch.y - oy);
        else {
          complete = false;
          if (!patch.pending) void load(patch).catch(error => {
            if (disposed) return;
            console.warn('[Terrain] Mountain border unavailable', error);
            patch.unavailable = true;
            redraw();
          });
        }
      }
      return complete;
    },
    async tile(ctx: CanvasRenderingContext2D, area: Bounds, ox: number, oy: number, wanted: () => boolean) {
      for (const patch of patches) {
        if (!overlaps(patch, area)) continue;
        if (disposed || !wanted()) return;
        await load(patch);
        if (patch.bitmap && wanted()) ctx.drawImage(patch.bitmap, patch.x - ox, patch.y - oy);
      }
    },
    dispose() { disposed = true; patches.forEach(p => p.bitmap?.close()); },
  };
}
