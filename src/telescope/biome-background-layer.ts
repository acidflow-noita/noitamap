import { biomeBackgroundRevisions } from 'virtual:noitamap-data-archives';
import boundaries from '../data/biome_boundries_py.tailwind.json';
import { getZip } from '../data-archive';
import { BIOME_BACKGROUND_MAP, NG_PLUS_ORB_BACKGROUNDS, NG_PLUS_WALL_TEXTURE, STATIC_TERRAIN_BIOMES, CARVED_ROOM_BIOMES, WORLD_HEIGHT } from './terrain-metadata';
import { immutableTelescopeAssets, revisionedAssetUrl } from './immutable-assets';
import { createBiomeBackgroundTiles, type BiomeBackgroundRegion } from './biome-background-tile-source';
import { installViewportLayerDrawing } from './instant-terrain-viewport';

const phaseX = -17920, phaseY = -7168;

/** Keep every SVG subpath in one clip, including oppositely wound holes. */
export function biomeBackgroundGeometry(biomes: { filename: string; svg_map_path: string }[]) {
  const regions: BiomeBackgroundRegion[] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const biome of biomes) {
    const textureKey = BIOME_BACKGROUND_MAP[biome.filename];
    // Carved rooms supply the backdrop only inside their air, never over EDR.
    if (!textureKey || STATIC_TERRAIN_BIOMES.has(biome.filename) || CARVED_ROOM_BIOMES.has(biome.filename)) continue;
    const rings: BiomeBackgroundRegion['rings'] = [];
    let ring: BiomeBackgroundRegion['rings'][number] = [];
    const tokens = biome.svg_map_path.trim().split(/\s+/);
    for (let i = 0; i < tokens.length;) {
      const command = tokens[i++];
      if (command === 'Z') continue;
      if (command !== 'M' && command !== 'L') throw new Error('Invalid biome background boundary');
      const x = Number(tokens[i++]) * 512 + phaseX;
      const sourceY = Number(tokens[i++]) * 512 + phaseY;
      // The normal-world bake repeats its last biome-map row through hell.
      // Continue the orthogonal bottom edge as one contour (including holes),
      // avoiding a separate rectangle seam. Only the clip grows; artwork tiles
      // at native size with the same phase in both vertical worlds.
      const y = sourceY === phaseY + WORLD_HEIGHT ? sourceY + WORLD_HEIGHT : sourceY;
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('Invalid biome background coordinate');
      if (command === 'M') { ring = []; rings.push(ring); }
      ring.push({ x, y });
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
    }
    if (rings.length) regions.push({ textureKey, rings });
  }
  if (!regions.length || maxX <= minX || maxY <= minY) throw new Error('No biome backgrounds');
  return { regions, originX: minX, originY: minY, width: maxX - minX, height: maxY - minY, phaseX, phaseY };
}

/** Nightmare's generators paint different biome cells for every seed. Group adjacent
 * cells with the same artwork, extending the edge rows into heaven and hell. */
export function generatedBiomeBackgroundGeometry(pixels: Uint32Array, worldSize: number, worldCenter: number,
  config: Record<string, { color: number }>, isNGP = false, ngPlusWallCells?: Uint16Array) {
  const phaseX = -worldCenter * 512;
  const rowCount = pixels.length / worldSize;
  if (rowCount * 512 !== WORLD_HEIGHT) throw new Error("Invalid generated biome dimensions");
  const colors = new Map<number, string>();
  for (const [name, texture] of Object.entries(BIOME_BACKGROUND_MAP)) {
    if (config[name] && !STATIC_TERRAIN_BIOMES.has(name) && !CARVED_ROOM_BIOMES.has(name))
      colors.set(config[name].color & 0xffffff, texture);
  }
  const orbColors = new Map<number, string>();
  if (isNGP) for (const [name, texture] of Object.entries(NG_PLUS_ORB_BACKGROUNDS)) {
    if (config[name]) orbColors.set(config[name].color & 0xffffff, texture);
  }
  const groups = new Map<string, BiomeBackgroundRegion['rings']>();
  for (let row = 0; row < rowCount; row++) {
    const top = phaseY + (row === 0 ? -WORLD_HEIGHT : row * 512);
    const bottom = phaseY + (row === rowCount - 1 ? 2 * WORLD_HEIGHT : (row + 1) * 512);
    for (let col = 0; col < worldSize;) {
      const start = col++;
      const color = pixels[row * worldSize + start] & 0xffffff;
      const orb = orbColors.get(color);
      const textureKey = orb ?? colors.get(color);
      while (col < worldSize) {
        const next = pixels[row * worldSize + col] & 0xffffff;
        if (orbColors.get(next) !== orb || (orb ?? colors.get(next)) !== textureKey) break;
        col++;
      }
      if (!textureKey) continue;
      const left = phaseX + start * 512, right = phaseX + col * 512;
      const rings = groups.get(textureKey) ?? [];
      groups.set(textureKey, rings);
      // Bottom-row orb chambers repeat downward. There are no orb chambers above the map.
      const y0 = orb ? phaseY + row * 512 : top;
      rings.push([{ x: left, y: y0 }, { x: right, y: y0 },
        { x: right, y: bottom }, { x: left, y: bottom }]);
    }
  }
  const regions: BiomeBackgroundRegion[] = [...groups].map(([textureKey, rings]) => ({ textureKey, rings }));
  if (ngPlusWallCells?.length) {
    const rings = Array.from(ngPlusWallCells, cell => {
      const x = phaseX + (cell % worldSize) * 512, y = phaseY + Math.floor(cell / worldSize) * 512;
      return [{ x, y }, { x: x + 512, y }, { x: x + 512, y: y + 512 }, { x, y: y + 512 }];
    });
    regions.push({ textureKey: NG_PLUS_WALL_TEXTURE, rings, phaseX: 0, phaseY: 0 });
  }
  return { regions, originX: phaseX, originY: phaseY - WORLD_HEIGHT, width: worldSize * 512,
    height: WORLD_HEIGHT * 3, phaseX, phaseY };
}

const decodedTextures = new Map<string, ImageBitmap>();
async function loadTexture(path: string, pack: Awaited<ReturnType<typeof getZip>>) {
  if (path === NG_PLUS_WALL_TEXTURE) {
    const file = (await getZip('main'))?.file(path);
    if (!file) throw new Error('Missing NG+ wall material texture');
    return createImageBitmap(new Blob([await file.async('arraybuffer')], { type: 'image/png' }));
  }
  const filename = path.split('/').pop()!;
  const entry = pack?.file(filename) ?? pack?.file(filename.replace(/\.png$/i, '.webp'));
  if (entry) {
    try { return await createImageBitmap(await entry.async('blob')); }
    catch { /* An older offline installation may only have the standalone PNG. */ }
  }
  const revision = biomeBackgroundRevisions[filename];
  if (!revision) throw new Error("Missing biome background revision: " + filename);
  const response = await immutableTelescopeAssets.fetch("biome-background/" + filename, revision,
    () => fetch(revisionedAssetUrl("./biome_bg/" + filename, revision), { cache: "force-cache", signal: AbortSignal.timeout(30_000) }));
  if (!response.ok) throw new Error("Cannot load biome background " + filename + " (HTTP " + response.status + ")");
  return createImageBitmap(await response.blob());
}

async function loadLayer(geometry: ReturnType<typeof biomeBackgroundGeometry>) {
  const started = performance.now();
  const textures = new Map<string, ImageBitmap>();
  const paths = [...new Set(geometry.regions.map(region => region.textureKey))];
  const pack = paths.some(path => path !== NG_PLUS_WALL_TEXTURE && !decodedTextures.has(path))
    ? await getZip('biome_backgrounds', true) : null;
  const outcomes = await Promise.allSettled(paths.map(async path => {
    textures.set(path, decodedTextures.get(path) ?? await loadTexture(path, pack));
  }));
  const failed = outcomes.find(result => result.status === "rejected");
  for (const [path, bitmap] of textures) {
    const shared = decodedTextures.get(path);
    if (bitmap === shared) continue;
    if (failed || shared) bitmap.close();
    if (shared) textures.set(path, shared);
    else if (!failed) decodedTextures.set(path, bitmap);
  }
  if (failed) throw failed.reason;
  const tiles = createBiomeBackgroundTiles({ ...geometry, textures });
  console.info(`[OSD Bridge] Native biome backgrounds ready in ${((performance.now() - started) / 1000).toFixed(2)} seconds`, {
    textures: textures.size,
    decodedBytes: [...textures.values()].reduce((total, bitmap) => total + bitmap.width * bitmap.height * 4, 0),
    pixelsPerWorldPixel: 1,
  });
  return { ...geometry, tiles };
}

let ready: ReturnType<typeof loadLayer> | undefined;
/** Original artwork and bounded rendered tiles are shared across seeds/PWs. */
export function prepareBiomeBackgroundLayer() {
  // The toolbar already uses these exact polygons. Background textures are
  // selected by filename, independent of the overlay's display colors.
  return ready ??= Promise.resolve().then(() => loadLayer(biomeBackgroundGeometry(boundaries.biomes)))
    .catch(error => { ready = undefined; throw error; });
}

const generatedLayers = new WeakMap<Uint32Array, ReturnType<typeof loadLayer>>();
export function prepareGeneratedBiomeBackground(pixels: Uint32Array, worldSize: number, worldCenter: number,
  config: Record<string, { color: number }>, isNGP = false, ngPlusWallCells?: Uint16Array) {
  let layer = generatedLayers.get(pixels);
  if (!layer) {
    layer = loadLayer(generatedBiomeBackgroundGeometry(pixels, worldSize, worldCenter, config, isNGP, ngPlusWallCells))
      .catch(error => { generatedLayers.delete(pixels); throw error; });
    generatedLayers.set(pixels, layer);
  }
  return layer;
}

type BackgroundAttachment = {
  layer: Awaited<ReturnType<typeof prepareBiomeBackgroundLayer>>;
  source: any;
  item?: any;
  isCurrent: () => boolean;
  onAttach: (item: any) => void;
};
const attachedLayers = new WeakMap<object, Map<number, BackgroundAttachment>>();

function removeBackground(viewer: any, entry: BackgroundAttachment): void {
  try { if (entry.item) viewer.world.removeItem(entry.item); }
  catch { /* A closing viewer can already have detached its world. */ }
  finally { entry.source.destroy(); }
}

/** Hard navigation/baked handoff must also cancel attachments not in OSD yet. */
export function clearBiomeBackgroundLayers(viewer: any): void {
  const owner = viewer.viewer || viewer;
  const entries = attachedLayers.get(owner);
  attachedLayers.delete(owner);
  for (const entry of [...entries?.values() ?? []]) removeBackground(viewer, entry);
}

/** Share seed-independent sources, including pending OSD attachments. */
export function attachBiomeBackgroundLayer(
  viewer: any,
  layer: Awaited<ReturnType<typeof prepareBiomeBackgroundLayer>>,
  offsets: number[],
  isCurrent: () => boolean,
  onAttach: (item: any) => void,
  index = viewer.world.getItemCount(),
) {
  if (!isCurrent()) return;
  const owner = viewer.viewer || viewer;
  let entries = attachedLayers.get(owner);
  if (!entries) attachedLayers.set(owner, entries = new Map());
  for (const [offset, entry] of [...entries])
    if (entry.layer !== layer || !offsets.includes(offset)) removeBackground(viewer, entry);
  for (const offset of offsets) {
    if (!isCurrent()) return;
    const existing = entries.get(offset);
    if (existing) {
      existing.isCurrent = isCurrent;
      existing.onAttach = onAttach;
      if (existing.item) onAttach(existing.item);
      continue;
    }
    const source = layer.tiles.createSource(offset);
    const entry: BackgroundAttachment = { layer, source, isCurrent, onAttach };
    entries.set(offset, entry);
    const originalDestroy = source.destroy;
    let destroyed = false;
    source.destroy = () => {
      if (destroyed) return;
      destroyed = true;
      if (entries.get(offset) === entry) entries.delete(offset);
      originalDestroy.call(source);
    };
    // Background artwork is ready independently of shader compilation. Draw
    // the whole visible area now instead of loading OSD tiles until terrain starts.
    installViewportLayerDrawing(viewer, source);
    try {
      viewer.addTiledImage({
        tileSource: source, index,
        x: layer.originX + offset, y: layer.originY, width: layer.width,
        success: ({ item }: any) => {
          entry.item = item;
          if (destroyed || !entry.isCurrent()) {
            removeBackground(viewer, entry); return;
          }
          // The neutral sky can enter at index zero between queuing this
          // layer and OSD attaching it. Recheck its place relative to the
          // opaque capture and both sky layers before the first draw.
          const world = viewer.world;
          const own = world.getIndexOfItem?.(item);
          if (own >= 0) {
            for (let i = world.getItemCount() - 1; i > own; --i) {
              const base = world.getItemAt(i).source;
              if (base?.__staticBackground || base?.__seededSkyOverview || base?.__simplisticBase) {
                world.setItemIndex(item, i);
                break;
              }
            }
          }
          entry.onAttach(item);
        },
        error: () => source.destroy(),
      });
    } catch (error) { source.destroy(); throw error; }
  }
}
