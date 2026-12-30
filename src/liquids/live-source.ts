import Flatbush from 'flatbush';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { OPENING_MATERIAL_BLOCKS } from '../telescope/liquid-material-query';
import { FIXED_BOUNDARY } from './simulation/boundary';
import { LAB_FLOOR_ROWS } from './lab-floor';
import { templeBasins, templeFloors, templeRoofs } from './simulation/temple-roofs';
import { canSettleMaterials, getInstantLiquidClipping, resolveInstantLiquidMaterials } from '../telescope/instant-terrain-backend';
import { loadLiquidMaterialIds } from '../telescope/liquid-surfaces';
import { sceneMaterialAt, SCENE_UNTOUCHED } from '../telescope/scene-material-grid';
import type { TerrainScene } from '../telescope/terrain-scenes';
import { WORLD_HEIGHT, WORLD_TOP, isSkyOrHellRoom, type VerticalPlane } from '../telescope/terrain-metadata';
import type { MaskBounds } from './mask-index';

export interface LiveLiquidInput {
  seed: number;
  biomePixels?: Uint32Array;
  staticSpills?: boolean;
  liveBasins?: import('./basin-placements').BasinPlacements;
  bounds?: MaskBounds;
  worldCacheKey?: string;
  current?(): boolean;
  preview?(bounds: MaskBounds, pages: Uint16Array, signal: AbortSignal): Promise<boolean>;
  positionRoom?(scene: TerrainScene): Promise<TerrainScene>;
  scenes: readonly TerrainScene[];
  captured?: readonly TerrainScene[];
  loadScene(key: string): Promise<{ width: number; height: number; imgElement?: unknown } | null | undefined>;
}

type Block = { bounds: MaskBounds; pixels: Uint8Array; cells?: Uint16Array };

function chunkAt(x: number, y: number, width: number, plane: number) {
  const col = Math.floor((x + width * 256) / 512);
  const row = Math.floor((y - WORLD_TOP - plane * WORLD_HEIGHT) / 512);
  return row * width + ((col % width) + width) % width;
}

function geometry(bounds: MaskBounds) {
  const { x, y, width, height } = bounds;
  if (![x, y, width, height].every(Number.isSafeInteger) || width !== 256 || height !== 256 || x % 256 || y % 256)
    throw new Error('Live liquid masks require aligned 256px blocks');
  return Math.floor((y - WORLD_TOP) / WORLD_HEIGHT);
}

/** Only the requested 256px blocks are resolved. The shared warm GPU performs
 * material queries asynchronously; authored scenes use the same ID resolver
 * as the baker. No image-color classification and no second terrain setup. */
export async function createLiveLiquidSource(input: LiveLiquidInput) {
  const [clip, ids] = await Promise.all([getInstantLiquidClipping(input.seed), loadLiquidMaterialIds()]);
  if (!clip || (input.worldCacheKey && clip.worldCacheKey && input.worldCacheKey !== clip.worldCacheKey) ||
      input.current?.() === false) return null;
  // Index by the native 16-bit code, including zero for empty or unknown.
  const eligible = new Uint8Array(65536);
  for (const id of ids) if (id >= 0 && id < 32768) eligible[id + 1] = 255;
  const masks = clip.masks;
  // Unknown support keeps its usual protected boundary if the optional
  // reader is unavailable.
  const preview = input.preview && canSettleMaterials(input.seed) ? input.preview : undefined;
  // A failed optional scene read is safe to mask for this frame, but
  // must not turn into a permanent opening result on the next reload.
  let complete = true;
  if (preview && input.worldCacheKey) {
    const original = input;
    input = { ...original, async loadScene(key) {
      try {
        const source = await original.loadScene(key);
        const data = source?.imgElement;
        if (!source || !(data instanceof Uint8Array || data instanceof Uint8ClampedArray) ||
            data.length !== source.width * source.height * 4) complete = false;
        return source;
      } catch (error) { complete = false; throw error; }
    } };
  }
  const roof = preview && input.captured?.length ? templeRoofs(input, 40) : undefined;
  // Seed-specific artwork also needs the matching wet mask during ordinary
  // refraction, when no editable material grid is allocated.
  const basin = input.staticSpills && (preview || input.liveBasins) ? templeBasins(input) : undefined;
  const floor = preview && input.biomePixels && clip.owners[1]
    ? templeFloors(input, input.biomePixels, clip.owners[1].width) : undefined;
  const maskIndex = masks.length ? new Flatbush(masks.length) : null;
  for (const mask of masks) maskIndex!.add(mask.x, mask.y, mask.x + mask.width, mask.y + mask.height);
  maskIndex?.finish();
  const scenes = input.scenes.filter(scene => scene.width > 0 && scene.height > 0 && !scene.key.startsWith('static_tile/'));
  const sceneIndex = scenes.length ? new Flatbush(scenes.length) : null;
  for (const scene of scenes) sceneIndex!.add(scene.x, scene.y, scene.x + scene.width, scene.y + scene.height);
  sceneIndex?.finish();
  let queries = 0, queryMS = 0;
  const current = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (input.current?.() === false) throw new DOMException('Obsolete liquid source', 'AbortError');
  };
  async function paintTerrain({ bounds, pixels, cells }: Block, bytes?: Uint8Array) {
    let protectedPixels: Uint8Array | undefined;
    const bottom = bounds.y + (!bytes && basin ? basin.staticRows : bounds.height);
    for (const id of maskIndex?.search(bounds.x, bounds.y, bounds.x + bounds.width, bottom) ?? []) {
      const m = masks[id];
      const x0 = Math.max(bounds.x, m.x), x1 = Math.min(bounds.x + bounds.width, m.x + m.width);
      const y0 = Math.max(bounds.y, m.y), y1 = Math.min(bottom, m.y + m.height);
      if (x0 >= x1 || y0 >= y1) continue; // Flatbush includes adjacent rooms touching a block edge.
      const lookup = (cells || input.liveBasins) && basin?.read(m);
      const support = lookup ? await lookup : undefined;
      const top = !support && cells && roof && m.y >= bounds.y ? await roof(m) : undefined;
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) {
          const p = (y - m.y) * m.width + x - m.x;
          const bit = 1 << (p & 7), air = (m.airBits?.[p >> 3] ?? 0) & bit;
          if (air || (m.bits[p >> 3] & bit)) {
            const out = (y - bounds.y) * bounds.width + x - bounds.x;
            protectedPixels ??= new Uint8Array(pixels.length);
            // Overlapping stamps remain unknown, regardless of placement order.
            if (cells) cells[out] = protectedPixels[out] ? 0 : support?.cells[p] ?? (!air && top?.[p] ? FIXED_BOUNDARY : 0);
            if (input.liveBasins && (support || protectedPixels[out]))
              pixels[out] = protectedPixels[out] ? 0 : support?.wet?.[p] ?? 0;
            protectedPixels[out] = 1;
          }
        }
    }
    if (!bytes) return; // Authored basin inside an otherwise unowned chunk.
    const width = bounds.width;
    for (let y = 0, out = 0; y < bounds.height; y++) {
      let at = (bounds.height - 1 - y) * width * 4;
      const end = out + width;
      for (; out < end; out++, at += 4) {
        if (protectedPixels?.[out]) continue;
        const code = bytes[at] | (bytes[at + 1] << 8);
        if (cells) cells[out] = code;
        pixels[out] = eligible[code];
      }
    }
  }
  async function paintScenes({ bounds, pixels, cells }: Block, signal: AbortSignal) {
    const right = bounds.x + bounds.width, bottom = bounds.y + bounds.height;
    const hits = sceneIndex?.search(bounds.x, bounds.y, right, bottom) ?? [];
    for (const id of hits.sort((a, b) => a - b)) {
      current(signal);
      const scene = scenes[id];
      const left = Math.max(bounds.x, scene.x), top = Math.max(bounds.y, scene.y);
      if (left >= Math.min(right, scene.x + scene.width) || top >= Math.min(bottom, scene.y + scene.height)) continue;
      const source = await input.loadScene(scene.key);
      current(signal);
      if (!source || !(source.imgElement instanceof Uint8Array || source.imgElement instanceof Uint8ClampedArray)) {
        // An unresolved scene owns an unknown area. Never settle through it.
        if (cells) for (let y = top; y < Math.min(bottom, scene.y + scene.height); y++) {
          const row = (y - bounds.y) * bounds.width - bounds.x;
          cells.fill(0, row + left, row + Math.min(right, scene.x + scene.width));
        }
        continue;
      }
      const placed = input.positionRoom && isSkyOrHellRoom(scene.key) ? await input.positionRoom(scene) : scene;
      current(signal);
      // Sample only the intersection. Preserve the original variant, source
      // stride and absolute coordinates, including FORCE AIR and substitutions.
      const material = sceneMaterialAt(placed, { width: source.width, height: source.height, data: source.imgElement });
      const x1 = Math.min(right, scene.x + source.width), y1 = Math.min(bottom, scene.y + source.height);
      for (let y = top; y < y1; y++) for (let x = left; x < x1; x++) {
        const value = material((y - scene.y) * source.width + x - scene.x);
        if (value === SCENE_UNTOUCHED) continue;
        const at = (y - bounds.y) * bounds.width + x - bounds.x;
        if (cells) cells[at] = 0; // Authored cells, including FORCE AIR, are immutable.
        pixels[at] = eligible[value + 1] ?? 0;
      }
    }
  }
  // The captured layer is behind the live terrain. Its mask is only visible
  // in unowned chunks and through actual cutouts in the foreground. This
  // also applies to restored windows, where the raw cells are still packed.
  function clipCaptured(bounds: MaskBounds, pixels: Uint8Array) {
    basin?.clearCapture(bounds, pixels);
    const right = bounds.x + bounds.width, bottom = bounds.y + bounds.height;
    for (let y = bounds.y; y < bottom;) {
      const endY = Math.min(bottom, (Math.floor(y / 512) + 1) * 512);
      const plane = Math.floor((y - WORLD_TOP) / WORLD_HEIGHT);
      const owner = clip!.owners[plane + 1];
      if (owner) for (let x = bounds.x; x < right;) {
        const endX = Math.min(right, (Math.floor(x / 512) + 1) * 512);
        const chunk = chunkAt(x, y, owner.width, plane);
        const floor = owner.owners[chunk] < 0 && clip!.labFloors?.find(f =>
          x >= f.x && x < f.x + 512 && y >= f.y && y < f.y + LAB_FLOOR_ROWS);
        if (owner.owners[chunk] >= 0 || floor) {
          const limit = floor ? Math.min(endY, floor.y + LAB_FLOOR_ROWS) : endY;
          const ids = maskIndex?.search(x, y, endX - 1, limit - 1) ?? [];
          for (let row = y; row < limit; row++) {
            const base = (row - bounds.y) * bounds.width - bounds.x;
            if (!ids.length) { pixels.fill(0, base + x, base + endX); continue; }
            for (let at = base + x; at < base + endX; at++) {
              if (!pixels[at]) continue;
              let visible = false;
              for (const id of ids) {
                const m = masks[id], dx = at - base - m.x, dy = row - m.y;
                if (dx < 0 || dx >= m.width || dy < 0 || dy >= m.height) continue;
                const bit = dy * m.width + dx;
                if ((m.bits[bit >> 3] | (m.airBits?.[bit >> 3] ?? 0)) & (1 << (bit & 7))) {
                  visible = true; break;
                }
              }
              if (!visible) pixels[at] = 0;
            }
          }
        }
        x = endX;
      }
      y = endY;
    }
  }
  // A static chunk only needs the GPU for the displaced lab strip. A
  // captured basin takes precedence there, just as it does when painting.
  function staticSource(bounds: MaskBounds) {
    if (basin?.below(bounds)) return 'basin';
    if (clip!.labFloors?.some(f => f.y === bounds.y && f.x <= bounds.x && bounds.x < f.x + 512))
      return 'floor';
  }
  function needsReadback(bounds: MaskBounds) {
    const plane = geometry(bounds), owner = clip!.owners[plane + 1];
    if (!owner) return false;
    const chunk = chunkAt(bounds.x, bounds.y, owner.width, plane);
    return owner.owners[chunk] >= 0 || (plane === 0 && staticSource(bounds) === 'floor');
  }
  // The resolver owns one vertical plane per readback.
  async function paintBlocks(blocks: readonly Block[], signal: AbortSignal) {
    current(signal);
    if (!blocks.length || blocks.length > (preview ? OPENING_MATERIAL_BLOCKS : 2)) throw new Error('Invalid liquid batch');
    const plane = geometry(blocks[0].bounds), owner = clip!.owners[plane + 1];
    const terrain: Block[] = [];
    const floorBlocks: Block[] = [];
    for (const block of blocks) {
      const { bounds, pixels, cells } = block;
      if (geometry(bounds) !== plane || pixels.length !== 256 * 256 || (cells && cells.length !== pixels.length))
        throw new Error('Live liquid masks require aligned 256px blocks on one plane');
      if (!owner) continue;
      const chunk = chunkAt(bounds.x, bounds.y, owner.width, plane);
      if (owner.owners[chunk] >= 0) { terrain.push(block); continue; }
      const source = (cells || input.liveBasins) && plane === 0 ? staticSource(bounds) : undefined;
      if (source === 'basin') {
        await paintTerrain(block);
        current(signal);
      } else if (source === 'floor' && cells) {
        terrain.push(block);
        floorBlocks.push(block);
      } else if (cells && plane === 0 && bounds.y % 512 === 0 && owner.owners[chunk - owner.width] >= 0 &&
          input.biomePixels?.length === owner.width * 48 &&
          (input.biomePixels[chunk] & 0xffffff) === (GENERATOR_CONFIG.solid_wall.color & 0xffffff)) {
        // A ledge above static dense rock can drain to the chunk boundary.
        // Only its top row is needed. Never infer a floor through a stamp.
        const right = bounds.x + bounds.width;
        cells.fill(FIXED_BOUNDARY, 0, bounds.width);
        for (const id of maskIndex?.search(bounds.x, bounds.y, right - 1, bounds.y) ?? []) {
          const m = masks[id];
          if (m.y <= bounds.y && m.y + m.height > bounds.y)
            cells.fill(0, Math.max(m.x - bounds.x, 0), Math.min(m.x + m.width, right) - bounds.x);
        }
      } else if (cells && floor && plane === 0 && (bounds.y + bounds.height) % 512 === 0 &&
          owner.owners[chunk + owner.width] >= 0) {
        // Static chunks have no terrain readback. Check only their shared
        // edge with the generated row below, without painting the room.
        const y = bounds.y + bounds.height - 1;
        const ids = maskIndex?.search(bounds.x, y, bounds.x + bounds.width - 1, y) ?? [];
        await floor(bounds, cells, chunk, ids.map(id => masks[id]));
        current(signal);
      }
    }
    if (terrain.length) {
      const started = performance.now();
      const result = await resolveInstantLiquidMaterials(input.seed,
        terrain.map(({ bounds: b }) => ({ x0: b.x, y0: b.y, w: b.width, h: b.height })), plane as VerticalPlane, signal);
      current(signal);
      queries++; queryMS += performance.now() - started;
      if (!result || result.length !== terrain.length || result.some(bytes => bytes.length !== 256 * 256 * 4)) return false;
      for (let i = 0; i < terrain.length; i++) {
        current(signal);
        await paintTerrain(terrain[i], result[i]);
      }
      // Keep the same strip as the shader, plus one row of solid support.
      // A 256px read must not expose any more of the captured wall.
      for (const { pixels, cells } of floorBlocks) {
        pixels.fill(0, LAB_FLOOR_ROWS * 256);
        cells!.fill(0, (LAB_FLOOR_ROWS + 1) * 256);
        cells!.fill(FIXED_BOUNDARY, LAB_FLOOR_ROWS * 256, (LAB_FLOOR_ROWS + 1) * 256);
      }
    }
    for (const block of blocks) {
      current(signal);
      await paintScenes(block, signal);
    }
    current(signal);
    return true;
  }
  return {
    preview,
    needsReadback,
    clipCaptured,
    complete: () => complete,
    stats: () => ({ queries, queryMS }),
    wet: (code: number) => eligible[code] ?? 0,
    paintBlocks,
    paint: (bounds: MaskBounds, pixels: Uint8Array, signal: AbortSignal) => paintBlocks([{ bounds, pixels }], signal),
  };
}
