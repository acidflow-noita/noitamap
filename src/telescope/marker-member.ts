import { canonicalEntityId } from './entity-canonical';
import { usesDustAnimation } from '../portals/card-data';
import { visitSpawnMembers } from './generation-page';
import { indexMarkerBounds } from './marker-bounds';
import type { WorldKernel } from './world-kernel';
import { markerAnchor, memberTemplate, projectMarkerGroup, type AtlasEntry, type MarkerItem } from './marker-projection';
import { MarkerRecords, type PackedMarkers } from './marker-records';
import { readMarkerTransfer, type MarkerTransfer } from './marker-transfer';
import type { POI } from './telescope-adapter';

type Species = { sprite?: MarkerItem; dust: boolean; crystal: boolean };

/** One stream per fresh world set. Write ordered rows and their exact hit
 * rectangles together so only the compact table survives between pages. */
export class MarkerStream {
  readonly records = new MarkerRecords(this);
  readonly known: Pick<MarkerItem, 'osdX' | 'osdY'>[] = [];
  readonly rotated: number[] = [];
  readonly trapRows: number[] = [];
  readonly lukkiRows: number[] = [];
  private species = new Map<string, Species>();
  private anchors: (AtlasEntry | null)[] = [];
  private count = 0;
  private coords: Float64Array;
  private refs: Int32Array;
  private bounds: Float64Array;

  constructor(private atlas: Record<string, AtlasEntry>, groups: PackedMarkers['groups'], private skip: boolean) {
    const roots = groups.reduce((sum, [, length]) => sum + length, 0);
    const capacity = 256 + Math.ceil(roots * (skip ? .25 : 1.25));
    this.coords = new Float64Array(capacity * 6);
    this.refs = new Int32Array(capacity * 6);
    this.bounds = new Float64Array(capacity * 4);
  }

  private grow() {
    const coords = new Float64Array(this.coords.length * 2);
    const refs = new Int32Array(this.refs.length * 2);
    const bounds = new Float64Array(this.bounds.length * 2);
    coords.set(this.coords); refs.set(this.refs); bounds.set(this.bounds);
    this.coords = coords; this.refs = refs; this.bounds = bounds;
  }

  /** The compact packet never contains custom child fields. Only crystals
   * need full expansion, including IDs for the synthetic Houre and the
   * crystal-specific filtering of other ghosts from that same group. */
  private keepPacked = (entity: string) => {
    if (this.skip) return true;
    let value = this.species.get(entity);
    if (!value) {
      const sprite = memberTemplate(entity, this.atlas);
      value = { sprite, dust: !!sprite && usesDustAnimation(sprite.poi), crystal: canonicalEntityId(entity) === 'ghost_crystal' };
      this.species.set(entity, value);
    }
    return !value.crystal;
  };

  async project(value: MarkerTransfer, world: string, pw: number, center: number, group: number, offset: number) {
    const origins = new WeakMap<POI, POI>();
    const batch = readMarkerTransfer(value, world, offset, this.keepPacked);
    const append = this.records.appender(group, offset, batch, origins);
    const page = !Array.isArray(value) && 'page' in value && value.page;
    let root = 0;
    const visit = (entity: string, biome: string, x: number, y: number, child: number, count: number) => {
      const { sprite, dust } = this.species.get(entity)!;
      if (!sprite) return;
      // Match the horde radius and angle before the sprite offset. Adding
      // zero on lone spawns also preserves the original -0 to +0 behavior.
      const angle = (child / count) * 2 * Math.PI;
      this.records.member(pw, group, root, child, biome, sprite,
        x + (count === 1 ? 0 : Math.cos(angle) * 12),
        y + (count === 1 ? 0 : Math.sin(angle) * 12), dust);
    };
    const packed = page ? (index: number, pending: MarkerItem[]) => {
      if (pending.length) { append(pending); pending.length = 0; }
      root = offset + index;
      visitSpawnMembers(page, index, visit);
    } : undefined;
    append(await projectMarkerGroup(batch, pw, center, this.atlas, this.skip, undefined, origins, packed));
  }

  ordinary(item: MarkerItem, group: number, root: number, child: number, sprite: number, patch: number) {
    if (item.poi.isTaikasauva) this.rotated.push(this.count);
    this.write(item.pw, group, root, child, sprite, patch, item.osdX, item.osdY, item.w, item.h,
      item.poi.x, item.poi.y, group >= 0 && usesDustAnimation(item.poi), item.spriteKey);
  }

  write(pw: number, group: number, root: number, child: number, sprite: number, patch: number,
    osdX: number, osdY: number, w: number, h: number, x: number, y: number, dust: boolean, key: MarkerItem['spriteKey']) {
    const i = this.count * 6, j = this.count * 4;
    if (i === this.coords.length) this.grow();
    this.count++;
    const r = this.refs, c = this.coords, b = this.bounds;
    let anchor = this.anchors[sprite];
    if (anchor === undefined) {
      anchor = this.anchors[sprite] = markerAnchor(Array.isArray(key) ? key[0] : key, this.atlas) ?? null;
    }
    // Packed horde members bypass addMarkerItem. Snap the pose before
    // indexing it, keeping the original POI coordinates and shared ID.
    if (anchor?.lukki) {
      osdX = Math.round(osdX);
      osdY = Math.round(osdY);
      this.lukkiRows.push(i);
    }
    r[i] = pw; r[i + 1] = group; r[i + 2] = root; r[i + 3] = child; r[i + 4] = sprite; r[i + 5] = patch;
    c[i] = osdX; c[i + 1] = osdY; c[i + 2] = w; c[i + 3] = h; c[i + 4] = x; c[i + 5] = y;
    if (anchor?.trap) this.trapRows.push(i);
    const left = osdX - (anchor?.ox ?? w / 2), top = osdY - (anchor?.oy ?? h / 2);
    b[j] = left; b[j + 1] = top; b[j + 2] = left + w; b[j + 3] = top + h;
    if (dust) this.known.push({ osdX, osdY });
  }

  // Borrow the current buffers only while preparing the completed scan.
  // The final index still trims the arrays after all fixed markers arrive.
  positionView() { return this.records.positionView(this.coords, this.refs); }
  get length() { return this.count; }
  shiftCard(row: number, dy: number) {
    this.coords[row * 6 + 1] += dy;
    this.coords[row * 6 + 5] += dy;
    this.bounds[row * 4 + 1] += dy;
    this.bounds[row * 4 + 3] += dy;
  }
  coordinates() { return this.coords.slice(0, this.count * 6); }
  references() { return this.refs.slice(0, this.count * 6); }
  index(engine?: WorldKernel) { return indexMarkerBounds(this.bounds.subarray(0, this.count * 4), engine); }
}
