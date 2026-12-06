import { installViewportLayerDrawing } from './instant-terrain-viewport';
import { createPixelSceneTileSource } from './pixel-scene-tile-source';

const artwork = import.meta.glob<string>('./assets/ng-plus-water/*.png', {
  eager: true, import: 'default', query: '?url&no-inline',
});
const WATER = 0x0000ff;

/** The capture mod retained these Water cells but cleared much of the terrain
 * holding them in. Only restore a pocket if it survives this seed's Lua map. */
export function ngPlusWaterPlacements(pixels: Uint32Array, worldSize: number, worlds: readonly number[]) {
  return Object.entries(artwork).flatMap(([path, url]) => {
    const [x, y] = path.slice(path.lastIndexOf('/') + 1, -4).split('_').map(Number);
    const pw = Math.floor((x + worldSize / 2) / worldSize);
    const col = x + worldSize / 2 - pw * worldSize;
    if (!worlds.includes(pw) || (pixels[(y + 14) * worldSize + col] & 0xffffff) !== WATER) return [];
    return [{ osdX: x * 512, osdY: y * 512, w: 512, h: 512, sceneKey: url }];
  });
}

export async function addNGPlusWater(viewer: any, pixels: Uint32Array, worldSize: number, worlds: readonly number[],
  generationId: number, index: number, isCurrent: () => boolean, onAdd: (item: any) => void) {
  const placements = ngPlusWaterPlacements(pixels, worldSize, worlds);
  if (!placements.length || !isCurrent()) return;
  const bitmaps = new Map<string, ImageBitmap>();
  const lifetime = new AbortController();
  const release = () => {
    lifetime.abort();
    for (const bitmap of bitmaps.values()) bitmap.close();
    bitmaps.clear();
  };
  try {
    await Promise.all([...new Set(placements.map(p => p.sceneKey))].map(async url => {
      const response = await fetch(url, { signal: lifetime.signal });
      if (!response.ok) throw new Error(`Failed to load NG+ water artwork (HTTP ${response.status})`);
      const bitmap = await createImageBitmap(await response.blob());
      if (lifetime.signal.aborted || !isCurrent()) bitmap.close();
      else bitmaps.set(url, bitmap);
    }));
  } catch (error) {
    release();
    if (isCurrent()) console.warn('[Terrain] NG+ water artwork unavailable', error);
    return;
  }
  if (!isCurrent()) { release(); return; }
  const { source, originX, originY, width } = createPixelSceneTileSource({
    items: placements, bitmapByKey: bitmaps, generationId, maxCacheBytes: 4 * 1024 * 1024,
    releaseBitmaps: release,
  });
  source.getTileUrl = (level: number, x: number, y: number) => `ng-plus-water://${generationId}/${level}/${x}/${y}`;
  installViewportLayerDrawing(viewer, source);
  try {
    viewer.addTiledImage({ tileSource: source, x: originX, y: originY, width, index,
      success: ({ item }: any) => {
        if (isCurrent()) onAdd(item);
        else viewer.world.removeItem(item);
      },
      error: () => source.destroy(),
    });
  } catch (error) { source.destroy(); throw error; }
}
