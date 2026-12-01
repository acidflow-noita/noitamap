import type OSD from 'openseadragon';
import type { SunEffect } from './placements';

export const UPPER_MOON_MASK_URL = new URL('../assets/backgrounds/upper-moon-mask.png', import.meta.url).href;
const BACKGROUNDS = {
  sun: UPPER_MOON_MASK_URL,
  dark_sun: new URL('../assets/backgrounds/dark-sun-hell.png', import.meta.url).href,
  dark_sun_baked: new URL('../assets/backgrounds/dark-sun-hell-baked.png', import.meta.url).href,
};
// Full scene origins from Noita's spliced/_moon.bat and _moon_dark.bat.
// These are terrain footprints, not the much larger particle/glow bounds.
export const MOON_BOUNDS = {
  sun: { x: 0, y: -26112, width: 512 },
  dark_sun: { x: 0, y: 37512, width: 512 },
} as const;

// A baked DZI contains the Moon itself. Clear its samples before the drawer
// filters them, including copies in adjacent tiles' two-pixel overlap.
function bakedMoonRect(tile: OSD.Tile): [number, number, number, number] | undefined {
  const item = tile.tiledImage;
  if (!item || !(item.source as OSD.TileSource & { __bakedDzi?: boolean }).__bakedDzi) return;
  const layer = item.getBoundsNoRotate(true);
  const moon = MOON_BOUNDS.sun;
  const pixels = item.source.dimensions.x * item.source.getLevelScale(tile.level);
  const scale = pixels / layer.width;
  const size = moon.width * scale;
  // Coarser samples also contain terrain from outside this scene.
  if (size < 1) return;
  const x = Math.round((moon.x - layer.x) * scale - tile.bounds.x * pixels);
  const y = Math.round((moon.y - layer.y) * scale - tile.bounds.y * pixels);
  if (x >= tile.sourceBounds.width || y >= tile.sourceBounds.height || x + size <= 0 || y + size <= 0) return;
  return [x, y, size, size];
}

interface PatchItem {
  _isMarkerLayer?: boolean;
  setOpacity(opacity: number): void;
}
export interface MoonPatchViewer extends Pick<OSD.Viewer, 'addHandler' | 'removeHandler'> {
  addTiledImage(options: {
    tileSource: { type: 'image'; url: string; buildPyramid: boolean };
    x: number; y: number; width: number; opacity: number; blendTime: number;
    success(event: { item: PatchItem }): void; error(): void;
  }): void;
  world: {
    viewer: { tileCache: Pick<OSD.TileCache, 'getLoadedTilesFor'> };
    requestTileInvalidateEvent: OSD.World['requestTileInvalidateEvent'];
    removeItem(item: PatchItem): void;
    getItemCount(): number; getItemAt(index: number): PatchItem;
    setItemIndex(item: PatchItem, index: number): void;
    addHandler(name: 'add-item', callback: () => void): void;
    removeHandler(name: 'add-item', callback: () => void): void;
  };
}
type Patch = { item?: PatchItem; opacity: number };
let lastMoonInvalidation = 0;

/** Cover each original Moon while its replacement Sun is visible. The regular
 * sky painter restores the open sky across the upper Moon scene on tile load. */
export class MoonPatches {
  private patches = new Map<SunEffect, Patch>();
  private visible = new Set<SunEffect>();
  private destroyed = false;
  private orderPending = false;
  constructor(private viewer: MoonPatchViewer, private failure: () => void, private baked = false) {
    viewer.world.addHandler('add-item', this.scheduleOrder);
  }
  show(effects: readonly SunEffect[]) {
    if (this.destroyed) return;
    if (effects.length === this.visible.size && effects.every(effect => this.visible.has(effect))) return;
    this.visible = new Set(effects);
    for (const effect of effects) {
      if (this.patches.has(effect)) continue;
      const patch: Patch = { opacity: 0 };
      this.patches.set(effect, patch);
      this.viewer.addTiledImage({
        tileSource: { type: 'image', url: BACKGROUNDS[effect === 'dark_sun' && this.baked ? 'dark_sun_baked' : effect], buildPyramid: false },
        ...MOON_BOUNDS[effect], opacity: 0, blendTime: 0,
        success: ({ item }) => {
          if (this.destroyed) { this.viewer.world.removeItem(item); return; }
          patch.item = item;
          this.orderLayers();
          this.setOpacity(effect, patch, this.visible.has(effect) ? 1 : 0);
        },
        error: () => { if (!this.destroyed) this.failure(); },
      });
      if (this.destroyed) return;
    }
    for (const [effect, patch] of this.patches) this.setOpacity(effect, patch, this.visible.has(effect) ? 1 : 0);
  }
  private setOpacity(effect: SunEffect, patch: Patch, opacity: number) {
    if (!patch.item || patch.opacity === opacity) return;
    patch.opacity = opacity;
    patch.item.setOpacity(opacity);
    if (effect === 'sun' && this.baked) this.setBakedMoonHidden(!!opacity);
  }
  private clearBakedMoon = (event: OSD.TileInvalidatedEvent) => {
    const rect = bakedMoonRect(event.tile);
    if (!rect) return;
    return event.getData('context2d').then(async ctx => {
      if (!this.destroyed && this.visible.has('sun') && !(await event.outdated())) ctx.clearRect(...rect);
    });
  };
  private setBakedMoonHidden(hidden: boolean) {
    if (hidden) this.viewer.addHandler('tile-invalidated', this.clearBakedMoon);
    else this.viewer.removeHandler('tile-invalidated', this.clearBakedMoon);
    const world = this.viewer.world;
    const affected = world.viewer.tileCache.getLoadedTilesFor(null).filter(tile => bakedMoonRect(tile));
    if (affected.length) {
      lastMoonInvalidation = Math.max(Date.now(), lastMoonInvalidation + 1);
      void world.requestTileInvalidateEvent(affected, lastMoonInvalidation, true);
    }
  }
  private scheduleOrder = () => {
    if (this.orderPending || this.destroyed) return;
    this.orderPending = true;
    // OSD calls add-item before success assigns _isMarkerLayer. Order after
    // that callback so a freshly rebuilt marker layer stays above the patches.
    queueMicrotask(() => { this.orderPending = false; this.orderLayers(); });
  };
  private orderLayers() {
    if (this.destroyed) return;
    const world = this.viewer.world;
    const items = Array.from({ length: world.getItemCount() }, (_, i) => world.getItemAt(i));
    const patches = [...this.patches.values()].flatMap(p => p.item && items.includes(p.item) ? [p.item] : []);
    if (!patches.length) return;
    const rest = items.filter(item => !patches.includes(item));
    const ordered = [...rest.filter(item => !item._isMarkerLayer), ...patches, ...rest.filter(item => item._isMarkerLayer)];
    ordered.forEach((item, index) => {
      if (world.getItemAt(index) !== item) world.setItemIndex(item, index);
    });
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.baked && this.patches.get('sun')?.opacity) this.setBakedMoonHidden(false);
    this.viewer.world.removeHandler('add-item', this.scheduleOrder);
    for (const patch of this.patches.values()) if (patch.item) this.viewer.world.removeItem(patch.item);
    this.patches.clear(); this.visible.clear();
  }
}
