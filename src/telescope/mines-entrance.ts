import { serializeTileLayer, type CachedTileLayer } from './tile-layer-cache';
import { loadOnce } from './load-once';
import { encodeSceneBitmap, encodeScenePixels } from './scene-bitmap-storage';
import type { GenerationResult, PixelScene } from './telescope-adapter';
import type { ScenePixels, TerrainSceneSource } from './terrain-scenes';
import { decodePngToRgba } from './png-decode';
import { WORLD_TOP } from './terrain-metadata';
import type { SceneEdgeWorld } from './scene-material-edges';

const entranceFiles = loadOnce(() => import('./telescope-assets'));
const stampModule = loadOnce(() => import('./mountain-stamp-materials'));
export { stampModule as primeEntranceLookup };
const entrancePainter = loadOnce(async () => {
  const [{ loadSceneMaterialPainter, readRGBA, writeRGBA }, { sceneMaterialGrid }, { paintWorldSceneEdges }, { EDGE_DECAL_HALO: pad }] = await Promise.all([
    import('./terrain-scenes'), import('./scene-material-grid'), import('./scene-material-edges'),
    import('noita-telescope-full-pixels/edge_decals.js'),
  ]);
  return { paint: await loadSceneMaterialPainter(), readRGBA, writeRGBA, sceneMaterialGrid, paintWorldSceneEdges, pad };
});

export const MINE_ENTRANCE_SUFFIX = '#mine-entrance';
type Grid = Pick<GenerationResult, 'worldSize' | 'worldCenter' | 'biomeData' | 'parallelWorlds'>;
type Stamp = readonly [name: string, dx: number, dy: number, width: number, height: number];
type StampCrop = {
  name: string;
  x: number;
  y: number;
  right: number;
  bottom: number;
  origin: { x: number; y: number };
  biome?: string;
  cell: number;
};
const leftBottom: Stamp = ['left_bottom', 0, 512, 192, 192];
const rightBottom: Stamp = ['right_bottom', 320, 512, 250, 250];
// The parts of data/scripts/biomes/mountain/*.lua that extend outside their
// own cell. Keep the game's LoadPixelScene order where the footprints overlap.
const materials = new Map<number, Stamp[]>([
  [0x008080, [leftBottom]], [0x018080, [leftBottom]],
  [0x608080, [['left_entrance_below', 512, 0, 512, 512]]],
  [0x208080, [['left_entrance_bottom', 0, 512, 512, 28], ['left_stub_edge', 0, 512, 192, 192]]],
  [0x204060, [['hall_b', 0, 512, 512, 160], ['hall_br', 512, 512, 88, 160],
    ['hall_r', 512, 0, 88, 512], ['hall_bottom', -512, 512, 512, 64], ['hall_bottom_2', 552, 512, 481, 34]]],
  [0x408080, [rightBottom]], [0x438080, [rightBottom]],
  [0x418080, [['right_entrance_bottom', 0, 512, 512, 28], rightBottom]],
  [0xe08080, [['right_stub', -38, 0, 550, 240]]],
]);
const rightBackground: Stamp = ['right_background', 0, 0, 562, 513];
const backgrounds = new Map<number, Stamp[]>([
  [0x608080, [['left_stub_background', 0, 0, 550, 512], ['left_entrance_below_background', 512, 0, 512, 512]]],
  [0x408080, [rightBackground]], [0x438080, [rightBackground]],
  [0xe08080, [['right_stub_background', -38, 0, 550, 512]]],
]);
const mineBiomes = new Map([[0xd57917, 'coalmine'], [0xd56517, 'coalmine_alt']]);
const mountainStubs = new Set([0x608080, 0xe08080]);
const empty = new Uint8Array(0);

/** Restore mountain stamps affected by clearing the Mines in the capture.
 * Keep the original placement and drawing order on both sides of the border. */
export function minesEntranceScenes({ biomeData, worldSize, worldCenter, parallelWorlds }: Grid, backdrop = false): PixelScene[] {
  const pixels = biomeData?.pixels;
  if (!pixels?.length || !worldSize) return [];
  const stamps = backdrop ? backgrounds : materials;
  const crops: StampCrop[] = [];
  const overhangs = new Map<number, StampCrop>();
  for (let col = 0; col < worldSize; col++) for (let row = 0; row < pixels.length / worldSize; row++) {
    const parts = stamps.get(pixels[row * worldSize + col] & 0xffffff);
    if (!parts) continue;
    for (const [name, dx, dy, width, height] of parts) {
      const left = (col - worldCenter) * 512 + dx, top = WORLD_TOP + row * 512 + dy;
      for (let y = top; y < top + height;) {
        const cy = Math.floor((y - WORLD_TOP) / 512);
        const bottom = Math.min(top + height, WORLD_TOP + (cy + 1) * 512);
        for (let x = left; x < left + width;) {
          const cx = Math.floor(x / 512);
          const right = Math.min(left + width, (cx + 1) * 512);
          const dest = ((cx + worldCenter) % worldSize + worldSize) % worldSize;
          const cell = cy * worldSize + dest, color = pixels[cell] & 0xffffff;
          const biome = mineBiomes.get(color);
          if (biome || (!backdrop && mountainStubs.has(color))) {
            const crop = { name, x, y, right, bottom, origin: { x: left, y: top }, biome, cell };
            crops.push(crop);
            // This template samples the Mines at its center even where its tail
            // extends into a captured stub. The empty capture lacks that biome.
            if (!biome && name === rightBottom[0]) {
              const centerX = Math.floor((left + width / 2) / 512) + worldCenter;
              const centerY = Math.floor((top + height / 2 - WORLD_TOP) / 512);
              const mine = mineBiomes.get(pixels[centerY * worldSize + (centerX + worldSize) % worldSize] & 0xffffff);
              if (mine) overhangs.set(cell, { ...crop, biome: mine });
            }
          }
          x = right;
        }
        y = bottom;
      }
    }
  }
  const pieces: PixelScene[] = [];
  for (const crop of crops) {
    // Replay any later foreground (notably right_stub) over exactly the tail
    // that was restored. Its transparent cells must retain the earlier stamp.
    const area = crop.biome ? crop : overhangs.get(crop.cell);
    if (!area) continue;
    const x = Math.max(crop.x, area.x), y = Math.max(crop.y, area.y);
    const width = Math.min(crop.right, area.right) - x, height = Math.min(crop.bottom, area.bottom) - y;
    if (width <= 0 || height <= 0) continue;
    for (const pw of parallelWorlds) {
      const offset = pw * worldSize * 512;
      pieces.push({ name: crop.name, key: 'mountain/' + crop.name + (backdrop ? '' : MINE_ENTRANCE_SUFFIX),
        variantKey: 'biome=' + area.biome, imgElement: empty, x: x + offset, y, width, height,
        entranceOrigin: { x: crop.origin.x + offset, y: crop.origin.y } });
    }
  }
  return pieces;
}

/** Apply all overlapping stamps to the same neighborhood before presenting it.
 * Both the live decoration layer and the baker draw these same chunk crops. */
export type EntranceWorld = Grid & Pick<GenerationResult, 'seed' | 'gameMode' | 'ngPlus' | 'dailySeed' | 'tileLayers'>;
export function minesEntranceTiles(result: EntranceWorld): PixelScene[] {
  const groups = new Map<string, PixelScene[]>();
  for (const piece of minesEntranceScenes(result)) {
    const key = Math.floor(piece.x / 512) + ',' + Math.floor(piece.y / 512);
    const previous = groups.get(key);
    if (previous) previous.push(piece);
    else groups.set(key, [piece]);
  }
  return Array.from(groups.values(), parts => {
    const x = Math.min(...parts.map(s => s.x)), y = Math.min(...parts.map(s => s.y));
    return { name: 'entrance', key: 'mountain/entrance' + MINE_ENTRANCE_SUFFIX, imgElement: empty, x, y,
      width: Math.max(...parts.map(s => s.x + s.width)) - x, height: Math.max(...parts.map(s => s.y + s.height)) - y,
      variantKey: [result.gameMode || 'normal', result.ngPlus, +!!result.dailySeed, +!!result.tileLayers.length].join('/'),
      entranceParts: parts };
  });
}

const art = new Map<string, Promise<ScenePixels>>();
async function entrancePNG(name: string) {
  const { readTelescopeAsset } = await entranceFiles();
  const file = await readTelescopeAsset('data/biome_impl/mountain/' + name + '.png');
  if (!file) throw new Error('Missing Mines entrance artwork: ' + name);
  return file;
}

/** Start only the four small, immutable PNG reads. The world's biome grid
 * decides which crops are needed. Reuse the normal bounded asset cache. */
export function primeEntranceBackdrops() {
  const names = new Set([...backgrounds.values()].flat().map(([name]) => name));
  return Promise.allSettled([...names].map(entrancePNG));
}

/** Decode the seed-independent stamp sources on the painting thread.
 * The actual layout still selects the pieces and resolves each material. */
export function primeEntrancePainter() {
  const names = new Set([...materials.values()].flat().map(([name]) => name));
  return Promise.allSettled([stampModule(), entrancePainter(), ...[...names].map(entranceMaterialSource)]);
}

function gameArt(name: string): Promise<ScenePixels> {
  let ready = art.get(name);
  if (!ready) {
    ready = (async () => {
      const file = await entrancePNG(name);
      return decodePngToRgba(await file.arrayBuffer());
    })().catch(error => { art.delete(name); throw error; });
    art.set(name, ready);
  }
  return ready;
}

type Piece = Pick<PixelScene, 'width' | 'height' | 'entranceOrigin' | 'name' | 'key' | 'variantKey'> & { x?: number; y?: number };
function cropPiece(scene: Piece, source: ScenePixels): ScenePixels {
  if (!scene.entranceOrigin || scene.x === undefined || scene.y === undefined)
    throw new Error('Missing Mines entrance placement: ' + scene.name);
  const dx = scene.x - scene.entranceOrigin.x, dy = scene.y - scene.entranceOrigin.y;
  const { width, height } = scene;
  if (dx < 0 || dy < 0 || dx + width > source.width || dy + height > source.height)
    throw new Error('Mines entrance artwork does not cover placement: ' + scene.name);
  if (!dx && !dy && width === source.width && height === source.height) return source;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row++) {
    const start = ((dy + row) * source.width + dx) * 4;
    data.set(source.data.subarray(start, start + width * 4), row * width * 4);
  }
  return { data, width, height };
}

export async function entranceBackdrop(scene: PixelScene) {
  return cropPiece(scene, await gameArt(scene.name));
}

/** Only the unmodified background is a straight PNG crop. Material and
 * entrance stamps still use the raw decoder, including hidden RGB channels. */
export async function entranceBackdropBitmap(scene: PixelScene): Promise<ImageBitmap> {
  if (!scene.entranceOrigin) throw new Error('Missing Mines entrance placement: ' + scene.name);
  const x = scene.x - scene.entranceOrigin.x, y = scene.y - scene.entranceOrigin.y;
  const file = await entrancePNG(scene.name);
  try {
    return await createImageBitmap(file, x, y, scene.width, scene.height, { colorSpaceConversion: 'none' });
  } catch {
    // Embedded browsers and the offline baker may support only ImageData.
    const piece = await entranceBackdrop(scene);
    return createImageBitmap(new ImageData(new Uint8ClampedArray(piece.data), piece.width, piece.height));
  }
}
export function backdropCropKey(scene: PixelScene) {
  const { x, y } = scene.entranceOrigin!;
  return scene.key + '/' + [scene.x - x, scene.y - y, scene.width, scene.height].join(',');
}

const colorArt = new Set(['hall_b', 'hall_br', 'hall_r']);
const materialSources = new Map<string, Promise<TerrainSceneSource>>();
export function entranceMaterialSource(name: string): Promise<TerrainSceneSource> {
  let ready = materialSources.get(name);
  if (!ready) {
    ready = Promise.all([gameArt(name), colorArt.has(name) ? gameArt(name + '_visual') : null]).then(([raw, visualArt]) => {
      const data = raw.data;
      // Black in the material template is a no-op. #000042 is FORCE AIR.
      let hasMaterial = false;
      for (let i = 0; i < data.length; i += 4) {
        if (!(data[i] || data[i + 1] || data[i + 2])) data[i + 3] = 0;
        else if (data[i + 3]) hasMaterial = true;
      }
      if (!hasMaterial) throw new Error('Empty Mines entrance material: ' + name);
      return { ...raw, data, visualArt };
    }).catch(error => { materialSources.delete(name); throw error; });
    materialSources.set(name, ready);
  }
  return ready;
}

// Keep original dimensions and the Lua origin when resolving a partial stamp.
type PaintWorld = Pick<EntranceWorld, 'tileLayers' | 'worldSize' | 'biomeData'> & {
  plans?: import('./mountain-stamp-materials').MountainStampPlans;
};
export type EntranceInput = { id: number; size: number; pixels: Uint32Array; layers: CachedTileLayer[] };
let nextEntrance = 0;

type StampMetadata = { dir: string; name: string; width: number; height: number };
type LookupStamp = (key: string) => StampMetadata | null | undefined;
const dimensions = new Map([...materials.values()].flat().map((stamp) => [stamp[0], stamp]));

/** Selecting Wang layers only reads each template's original center.
 * On a fresh desktop generation the HD catalogue already has those sizes.
 * The painters still load the actual PNGs. A missing, aliased or changed
 * record falls back to the original source, never the clipped tile size. */
export async function entranceInput(world: EntranceWorld, tiles: PixelScene[], catalogue?: LookupStamp): Promise<EntranceInput | undefined> {
  const [{ entranceLayersFor }, parts] = await Promise.all([
    stampModule(),
    Promise.all(tiles.flatMap(t => t.entranceParts ?? []).map(async part => {
      const record = catalogue?.('mountain/' + part.name);
      const stamp = dimensions.get(part.name);
      const source = stamp && record?.dir === 'mountain' && record.name === part.name &&
        record.width === stamp[3] && record.height === stamp[4]
        ? record : await entranceMaterialSource(part.name);
      return { source, origin: part.entranceOrigin! };
    })),
  ]);
  const layers = entranceLayersFor(world, parts);
  // Each painter may hold this layout. Fall back locally on an
  // unexpectedly large relevant region instead of cloning the whole world.
  if (layers.reduce((sum, layer) => sum + (layer.buffer?.byteLength ?? 0), 0) > 3 * 1024 * 1024) return;
  return { id: ++nextEntrance, size: world.worldSize, pixels: world.biomeData.pixels,
    layers: layers.map(serializeTileLayer) };
}

export async function entranceTileSource(scene: Pick<PixelScene, 'name' | 'x' | 'y' | 'width' | 'height' | 'entranceOrigin'>, visual: boolean, result: PaintWorld): Promise<TerrainSceneSource> {
  const [raw, { resolveMountainStamp }] = await Promise.all([
    entranceMaterialSource(scene.name), stampModule(),
  ]);
  const data = result.plans
    ? result.plans.resolve(result, raw, scene.name, scene.entranceOrigin!, scene)
    : resolveMountainStamp(result, raw, scene.entranceOrigin!, scene);
  return { ...raw, data, visualArt: visual ? raw.visualArt : null };
}

type Layers = (part: PixelScene) => { mid: boolean; visual: boolean };

export function entranceTileKey(parts: PixelScene[], tile: { variantKey?: string; x?: number; y?: number }, seed: number, layers: Layers) {
  const draws = parts.map(part => {
    const style = layers(part);
    return [part.name, part.entranceOrigin!.x, part.entranceOrigin!.y, part.variantKey, +style.mid, +style.visual].join(',');
  });
  return ['mountain/entrance-materials-v2', seed, tile.variantKey, tile.x, tile.y, ...draws].join('|');
}

type PersistEntrance = (blob: Blob, width: number, height: number) => Promise<void>;
export async function renderEntranceTile(tile: PixelScene, layers: Layers, result: PaintWorld,
  world?: SceneEdgeWorld, persist?: PersistEntrance, publish?: import('./scene-bitmap-storage').PublishBitmap) {
  const { paint, readRGBA, writeRGBA, sceneMaterialGrid, paintWorldSceneEdges, pad } = await entrancePainter();
  const { width, height } = tile, pixels = new Uint8ClampedArray(width * height * 4);
  const footprints = world ? new Uint8Array(width * height) : undefined;
  const grids: (ReturnType<typeof sceneMaterialGrid> & { clip: PixelScene })[] = [];
  let left = width, top = height, right = 0, bottom = 0;
  for (const part of tile.entranceParts!) {
    const style = layers(part);
    if (!style.mid) continue;
    const source = await entranceTileSource(part, style.visual, result);
    const placed = { ...part, ...part.entranceOrigin!, key: 'mountain/' + part.name, width: source.width, height: source.height };
    const painted = paint(placed, source);
    if (world) grids.push({ ...sceneMaterialGrid(placed, source), clip: part });
    for (let wy = part.y; wy < part.y + part.height; wy++) {
      const dst = (wy - tile.y) * width + part.x - tile.x;
      const src = (wy - placed.y) * source.width + part.x - placed.x;
      footprints?.fill(1, dst, dst + part.width);
      for (let dx = 0; dx < part.width; dx++) {
        const s = (src + dx) * 4;
        if (!source.data[s + 3]) continue;
        const tx = part.x - tile.x + dx, ty = wy - tile.y;
        left = Math.min(left, tx); top = Math.min(top, ty);
        right = Math.max(right, tx + 1); bottom = Math.max(bottom, ty + 1);
        writeRGBA(pixels, (dst + dx) * 4, readRGBA(painted.pixels, s));
      }
    }
  }
  if (world && footprints && left < right && top < bottom) {
    left = Math.max(0, left - pad); top = Math.max(0, top - pad);
    right = Math.min(width, right + pad); bottom = Math.min(height, bottom + pad);
    await paintWorldSceneEdges(pixels, width, top * width + left, tile.x + left, tile.y + top,
      right - left, bottom - top, world, grids, i => !!footprints[i]);
  }
  return !world || world.current() ? entranceBitmap(width, height, pixels, persist, publish) : null;
}

async function entranceBitmap(width: number, height: number, pixels: Uint8ClampedArray<ArrayBuffer>, persist?: PersistEntrance,
  publish?: import('./scene-bitmap-storage').PublishBitmap) {
  // The streamed painter already owns the final RGBA. Decode fresh and
  // cached entrances from the same ImageData, without a canvas readback.
  if (typeof OffscreenCanvas === 'undefined' ||
      (publish && typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined')) {
    const bitmap = await createImageBitmap(new ImageData(pixels, width, height));
    await publish?.(bitmap, width, height, 'composite');
    const blob = await encodeScenePixels(pixels).catch(() => null);
    return { bitmap, blob, width, height, kind: 'composite' as const };
  }
  const canvas = new OffscreenCanvas(width, height);
  let saving = false;
  const release = () => { canvas.width = canvas.height = 0; };
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const image = ctx.createImageData(width, height);
    image.data.set(pixels);
    ctx.putImageData(image, 0, 0);
    const bitmap = await createImageBitmap(canvas);
    publish?.(bitmap, width, height, 'composite');
    const encoding = encodeSceneBitmap(ctx).catch(() => null);
    if (persist) {
      // The complete bitmap is already drawable. Keep the source alive only
      // for encoding, independently of the caller's IndexedDB transaction.
      saving = true;
      void encoding.finally(release).then(blob => blob && persist(blob, width, height)).catch(() => {});
      return { bitmap, blob: null, width, height, kind: 'composite' as const };
    }
    return { bitmap, blob: await encoding, width, height, kind: 'composite' as const };
  } finally {
    if (!saving) release();
  }
}
