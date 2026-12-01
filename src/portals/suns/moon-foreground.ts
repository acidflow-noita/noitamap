import type OSD from 'openseadragon';
import type { CameraMatrix } from '../geometry';
import type { SunEffect } from './placements';

const SCENES = {
  sun: { x: 0, y: -26112, url: new URL('./moon.png', import.meta.url).href },
  dark_sun: { x: 0, y: 37512, url: new URL('./dark-moon.png', import.meta.url).href },
} as const;
const SIZE = 512; // Original _moon.bat / _moon_dark.bat splice dimensions.

interface MoonItem { _isMarkerLayer?: boolean }
export interface MoonViewer extends Pick<OSD.Viewer, 'addHandler' | 'removeHandler'> {
  addTiledImage(options: {
    tileSource: { type: 'image'; url: string; buildPyramid: false };
    x: number; y: number; width: number; blendTime: number;
    success(event: { item: MoonItem }): void; error(): void;
  }): void;
  world: {
    removeItem(item: MoonItem): void;
    getItemCount(): number; getItemAt(index: number): MoonItem;
    setItemIndex(item: MoonItem, index: number): void;
    addHandler(name: 'add-item', callback: () => void): void;
    removeHandler(name: 'add-item', callback: () => void): void;
  };
}

/** Locked quest foregrounds are regular transparent OSD images. Let OSD
 * handle filtering, culling and cache lifetime like any other scene art. */
export class MoonForeground {
  private requested = new Set<SunEffect>();
  private items: MoonItem[] = [];
  private destroyed = false;
  private pendingOrder = false;
  constructor(private viewer: MoonViewer, private locked: readonly SunEffect[]) {}

  update(camera: CameraMatrix, width: number, height: number) {
    if (width <= 0 || height <= 0 || this.destroyed) return;
    const { a, b, c, d, e, f } = camera;
    for (const effect of this.locked) {
      if (this.requested.has(effect)) continue;
      const { x, y, url } = SCENES[effect];
      const cx = a * (x + SIZE / 2) + c * (y + SIZE / 2) + e;
      const cy = b * (x + SIZE / 2) + d * (y + SIZE / 2) + f;
      const rx = (Math.abs(a) + Math.abs(c)) * SIZE / 2, ry = (Math.abs(b) + Math.abs(d)) * SIZE / 2;
      if (!(cx + rx >= 0 && cy + ry >= 0 && cx - rx <= width && cy - ry <= height)) continue;
      this.requested.add(effect);
      this.viewer.addTiledImage({
        tileSource: { type: 'image', url, buildPyramid: false }, x, y, width: SIZE, blendTime: 0,
        success: ({ item }) => {
          if (this.destroyed) { this.viewer.world.removeItem(item); return; }
          if (!this.items.length) this.viewer.world.addHandler('add-item', this.scheduleOrder);
          this.items.push(item);
          this.order();
        },
        error: () => { this.requested.delete(effect); },
      });
    }
  }
  private scheduleOrder = () => {
    if (this.pendingOrder) return;
    this.pendingOrder = true;
    // Marker tiles receive their marker flag in OSD's success callback.
    queueMicrotask(() => { this.pendingOrder = false; this.order(); });
  };
  private order() {
    if (this.destroyed) return;
    const world = this.viewer.world;
    const items = Array.from({ length: world.getItemCount() }, (_, i) => world.getItemAt(i));
    const moons = this.items.filter(item => items.includes(item));
    const other = items.filter(item => !moons.includes(item));
    const ordered = [...other.filter(item => !item._isMarkerLayer), ...moons, ...other.filter(item => item._isMarkerLayer)];
    ordered.forEach((item, i) => { if (world.getItemAt(i) !== item) world.setItemIndex(item, i); });
  }
  destroy() {
    this.destroyed = true;
    if (this.items.length) this.viewer.world.removeHandler('add-item', this.scheduleOrder);
    for (const item of this.items) this.viewer.world.removeItem(item);
    this.items.length = 0;
  }
}
