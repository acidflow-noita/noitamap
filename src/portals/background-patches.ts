import type { PortalPlacement } from './placements';
import type { PortalCamera } from './protocol';
import { getTileData } from '../data_sources/tile_data';

const rooms: Record<string, { url: string; markerX: number; markerY: number; width: number }> = {
  teleport_hourglass_return: {
    url: new URL('./assets/backgrounds/eye-room-interior.png', import.meta.url).href,
    markerX: 256, markerY: 255, width: 512,
  },
  teleport_meditation_cube_return: {
    url: new URL('./assets/backgrounds/meditation-chamber-interior.png', import.meta.url).href,
    markerX: 261, markerY: 254, width: 512,
  },
};
// Each crop includes its own world-aligned Lake texture through the porthole.
// Only the two known capture sites need a cover, even if a mod adds portals.
const bunkers = new Map([
  ['-12364:387', new URL('./assets/backgrounds/bunker-interior.png', import.meta.url).href],
  ['-12714:601', new URL('./assets/backgrounds/bunker2-interior.png', import.meta.url).href],
]);
// Match only the actual captured base sources, not arbitrary DZI layers:
// daily/previous-daily/local bakes contain loot as well as terrain.
const capturedTileRoots = getTileData('dynamic-main-branch').map(({ url }) => url.replace(/\.dzi$/, '_files/'));
// data/biome_impl/temple/wall_background.png, (239,49) through (292,102).
// All 27 Regular ending swirls fit this uniform #0c1019 crop.
const endingWall = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADYAAAA2CAIAAAADJ/2KAAAAbElEQVR4Ac3BoQEAMAjAsK4aMcv/j/JGkzd/aZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZM8yZO8A4GzAKFm37EpAAAAAElFTkSuQmCC';
const radius = 27;
interface PatchItem {
  setOpacity(opacity: number): void;
  setPosition?(position: { x: number; y: number }, immediately: boolean): void;
  setCroppingPolygons?(polygons: { x: number; y: number }[][]): void;
  resetCroppingPolygons?(): void;
  getFullyLoaded?(): boolean;
  getDrawArea?(): unknown;
  source?: { tilesUrl?: string };
}
function isCapturedBase(item: PatchItem) {
  return capturedTileRoots.some(root => item.source?.tilesUrl?.startsWith(root));
}
interface PatchViewer {
  addTiledImage(options: {
    tileSource: { type: 'image'; url: string; buildPyramid: boolean };
    x: number; y: number; width: number; opacity: number;
    success(event: { item: PatchItem }): void; error(): void;
  }): void;
  world: {
    removeItem(item: PatchItem): void;
    getItemCount(): number; getItemAt(index: number): PatchItem;
    setItemIndex(item: PatchItem, index: number): void;
    addHandler(name: 'add-item', callback: () => void): void;
    removeHandler(name: 'add-item', callback: () => void): void;
  };
}
interface Patch {
  id: string; x: number; y: number; url: string; width: number;
  requested: boolean; item?: PatchItem; opacity: number;
  clip?: PortalCamera;
}

// The worker includes portals whose 480×320 emission window intersects its
// output. During a retained pan the actual center may lie outside that bitmap.
function endingCoverage(site: PortalPlacement, frame?: PortalCamera | null) {
  if (!frame) return 'full';
  const { a, b, c, d, e, f } = frame.matrix;
  const x = a * site.x + c * site.y + e, y = b * site.x + d * site.y + f;
  const dx = radius * (Math.abs(a) + Math.abs(c)), dy = radius * (Math.abs(b) + Math.abs(d));
  if (x + dx <= 0 || y + dy <= 0 || x - dx >= frame.width || y - dy >= frame.height) return 'outside';
  return x >= dx && y >= dy && x + dx <= frame.width && y + dy <= frame.height ? 'full' : 'partial';
}

function clipEnding(patch: Patch, frame?: PortalCamera, attached = false) {
  // New worker replies often describe exactly the same crop. Updating a clip
  // invalidates the entire OSD frame, so only do it for a new transform.
  if (!attached) {
    const last = patch.clip;
    if (last === frame) return;
    if (last && frame && last.width === frame.width && last.height === frame.height) {
      const m = last.matrix, n = frame.matrix;
      if (m.a === n.a && m.b === n.b && m.c === n.c && m.d === n.d && m.e === n.e && m.f === n.f) return;
    }
  }
  patch.clip = frame;
  if (!patch.item) return;
  if (!frame) patch.item.resetCroppingPolygons?.();
  else {
    // Clip to precisely the four corners of the presented bitmap, even after
    // rotation or flip. Leave ordinary full patches on the fast drawer path.
    const { a, b, c, d, e, f } = frame.matrix, det = a * d - b * c;
    const corner = (x: number, y: number) => ({
      x: (d * (x - e) - c * (y - f)) / det - patch.x,
      y: (a * (y - f) - b * (x - e)) / det - patch.y,
    });
    patch.item.setCroppingPolygons?.([[corner(0, 0), corner(frame.width, 0),
      corner(frame.width, frame.height), corner(0, frame.height)]]);
  }
}

/** Static source-over images in OSD's existing drawer, BELOW the screen-blended
 * particle canvas AND every seed layer (including baked loot). RGB comes only
 * from clean authored art; surrounding rock/liquid stay intact.
 * Never erase a captured portal whose animated replacement is not displayed. */
export class PortalBackgroundPatches {
  private patches = new Map<string, Patch>();
  private endings = new Map<string, PortalPlacement>();
  private displayed = new Set<string>();
  private destroyed = false;
  constructor(private viewer: PatchViewer, portals: PortalPlacement[], private failure: (error: Error) => void) {
    this.viewer.world.addHandler('add-item', this.orderLayers);
    const layers = Array.from({ length: viewer.world.getItemCount() }, (_, i) => viewer.world.getItemAt(i));
    const worlds = capturedTileRoots.filter(root => layers.some(item => item.source?.tilesUrl?.startsWith(root)))
      .map(root => root.includes('-left.') ? -70 : root.includes('-right.') ? 70 : 0);
    for (const portal of portals) {
      if (portal.entity === 'teleport_ending' && portal.y === 12846) {
        const column = (portal.x - 266) / 512;
        if (Number.isInteger(column) && worlds.some(w => column >= w - 6 && column <= w + 2))
          this.endings.set(portal.id, portal);
      }
      const bunker = portal.entity === 'teleport_bunker_back' && bunkers.get(portal.x + ':' + portal.y);
      // Only the captured Regular map contains these frozen glows.
      if (bunker && !worlds.length) continue;
      const room = bunker ? { url: bunker, markerX: 24, markerY: 24, width: 48 } : rooms[portal.entity];
      if (room) this.patches.set(portal.id, { id: portal.id,
        x: portal.x - room.markerX, y: portal.y - room.markerY, url: room.url, width: room.width,
        requested: false, opacity: 0 });
    }
  }
  // Reuse the same few OSD images across all three worlds. Pending loads
  // follow their new site too, so a quick pan cannot resurrect an old cover.
  private leaseEnding(site: PortalPlacement) {
    let patch = this.patches.get(site.id);
    if (patch) return patch;
    for (const slot of this.patches.values()) {
      if (slot.url !== endingWall || this.displayed.has(slot.id)) continue;
      this.patches.delete(slot.id);
      patch = slot;
      clipEnding(slot);
      break;
    }
    patch ??= { id: '', x: 0, y: 0, width: radius * 2, url: endingWall, requested: false, opacity: 0 };
    patch.id = site.id; patch.x = site.x - radius; patch.y = site.y - radius;
    patch.item?.setPosition?.(patch, true);
    this.patches.set(site.id, patch);
    return patch;
  }
  showForPortals(ids: readonly string[], frame?: PortalCamera | null) {
    if (this.destroyed) return;
    this.displayed.clear();
    for (const id of ids) {
      const site = this.endings.get(id);
      if (!site || endingCoverage(site, frame) !== 'outside') this.displayed.add(id);
    }
    for (const id of this.displayed) {
      const site = this.endings.get(id);
      if (site) clipEnding(this.leaseEnding(site), frame && endingCoverage(site, frame) === 'partial' ? frame : undefined);
    }
    let ready = true;
    for (const patch of this.patches.values()) {
      const show = this.displayed.has(patch.id);
      if (show && !patch.requested) {
        patch.requested = true;
        this.viewer.addTiledImage({
          tileSource: { type: 'image', url: patch.url, buildPyramid: false },
          // OSD's default is source-over. Setting compositeOperation explicitly
          // would unnecessarily force its WebGL drawer through a 2D copy pass.
          x: patch.x, y: patch.y, width: patch.width, opacity: 0,
          success: ({ item }) => {
            // A queued OSD source may finish after toggle-off/reseed. It must
            // never resurrect a patch or remove someone else's map layer.
            if (this.destroyed) { this.viewer.world.removeItem(item); return; }
            patch.item = item;
            if (patch.url === endingWall) {
              item.setPosition?.(patch, true);
              if (patch.clip) clipEnding(patch, patch.clip, true);
            }
            this.orderLayers();
            this.setOpacity(patch, this.displayed.has(patch.id) ? 1 : 0);
          },
          error: () => {
            if (!this.destroyed) this.failure(new Error('Unable to load portal-free room background. Toggle portals off and on to retry.'));
          },
        });
        if (this.destroyed) return;
      }
      this.setOpacity(patch, show ? 1 : 0);
      // The captured glow must be covered before screen-blending a live frame.
      // Worker overscan can keep offscreen items active. OSD never requests
      // those tiles, so they must not delay visible animations.
      if (show && (!patch.item || (patch.item.getDrawArea?.() !== null &&
          patch.item.getFullyLoaded?.() === false))) ready = false;
    }
    return ready;
  }
  private orderLayers = () => {
    if (this.destroyed) return;
    const world = this.viewer.world;
    const items = Array.from({ length: world.getItemCount() }, (_, i) => world.getItemAt(i));
    const patches = [...this.patches.values()].flatMap(patch => patch.item && items.includes(patch.item) ? [patch.item] : []);
    // Captured backgrounds are opened first. Insert directly above them, not
    // just below _isMarkerLayer: baked DZIs embed spells/wands in their pixels.
    const withoutPatches = items.filter(item => !patches.includes(item));
    let baseEnd = 0;
    withoutPatches.forEach((item, i) => { if (isCapturedBase(item)) baseEnd = i + 1; });
    patches.forEach((item, offset) => {
      const index = baseEnd + offset;
      if (world.getItemAt(index) !== item) world.setItemIndex(item, index);
    });
  };
  private setOpacity(patch: Patch, opacity: number) {
    if (!patch.item || patch.opacity === opacity) return;
    patch.opacity = opacity;
    patch.item.setOpacity(opacity);
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.viewer.world.removeHandler('add-item', this.orderLayers);
    for (const patch of this.patches.values()) if (patch.item) this.viewer.world.removeItem(patch.item);
    this.patches.clear(); this.displayed.clear();
  }
}
