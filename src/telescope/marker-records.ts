import type { MarkerItem } from './marker-projection';
import type { POI } from './telescope-adapter';
import type { indexMarkerBounds } from './marker-bounds';
import type { MarkerStream } from './marker-member';
import { markerLayerCapacity } from './marker-layers';
import { settleCard, type Floor } from './spell-input';

type Patch = Record<string, unknown>;
type Groups = [string, POI[]][];
export interface PackedMarkers {
  groups: [string, number][];
  // Each row holds osdX, osdY, w, h, poi.x and poi.y.
  coordinates: Float64Array;
  // Each reference holds pw, group, root, child, sprite and patch.
  references: Int32Array;
  sprites: MarkerItem['spriteKey'][];
  patches: Patch[];
  synthetic: POI[];
  bounds: ReturnType<typeof indexMarkerBounds>;
}

function dictionary<T>() {
  const names = new Map<string, number>(), records = new Map<string, number>(), values: T[] = [];
  return { values, index(value: T) {
    const keys = typeof value === 'string' ? names : records;
    const key = typeof value === 'string' ? value : JSON.stringify(value);
    let index = keys.get(key);
    if (index === undefined) { index = values.length; keys.set(key, index); values.push(value); }
    return index;
  } };
}

/** The cached world already owns the POIs. Save references to its roots/children
 * and the small display overrides for a boss drop or a member of a horde. */
export class MarkerRecords {
  private coordinates: number[] = [];
  private references: number[] = [];
  private sprites = dictionary<MarkerItem['spriteKey']>();
  private patches = dictionary<Patch>();
  private hordePatches = new Map<string, number>();
  private memberSprites = new Map<MarkerItem, number>();
  private synthetic: POI[] = [];
  private loose: { item: MarkerItem; row: number }[] = [];
  constructor(private stream?: MarkerStream) {}

  member(pw: number, group: number, root: number, child: number, biome: string,
    sprite: MarkerItem, x: number, y: number, dust: boolean) {
    let patch = this.hordePatches.get(biome);
    if (patch === undefined) {
      patch = this.patches.index({ isHorde: true, biome });
      this.hordePatches.set(biome, patch);
    }
    // Packed enemies of one species share a template. Claim its sprite on
    // first emission, preserving sprite order even for multipart arrays.
    let key = this.memberSprites.get(sprite);
    if (key === undefined) {
      key = this.sprites.index(sprite.spriteKey);
      this.memberSprites.set(sprite, key);
    }
    this.stream!.write(pw, group, root, child, key, patch,
      x + sprite.osdX, y + sprite.osdY, sprite.w, sprite.h, x, y, dust, sprite.spriteKey);
  }

  append(items: MarkerItem[], group: number, offset: number, roots: POI[], origins?: WeakMap<POI, POI>) {
    this.appender(group, offset, roots, origins)(items);
  }
  /** Packed creature runs can interrupt the ordinary records at any point.
   * Build the references for the full page once to preserve their indices. */
  appender(group: number, offset: number, roots: POI[], origins?: WeakMap<POI, POI>) {
    // Most entries are roots. Store their numeric position directly and
    // reserve a pair only for a container's child.
    const refs = new Map<POI, number | [number, number]>();
    roots.forEach((poi, i) => {
      refs.set(poi, offset + i);
      if (Array.isArray(poi.items)) poi.items.forEach((child: POI, j: number) => refs.set(child, [offset + i, j]));
    });
    return (items: MarkerItem[]) => {
      for (const item of items) {
        const { poi, pw, osdX, osdY, w, h, spriteKey } = item;
        const source = origins?.get(poi) ?? poi, ref = refs.get(source);
        let patch = -1;
        if (ref !== undefined && source !== poi) {
          const extra: Patch = {};
          for (const key of Object.keys(poi)) if (key !== 'x' && key !== 'y' && poi[key] !== source[key]) extra[key] = poi[key];
          patch = this.patches.index(extra);
        }
        const sourceGroup = ref === undefined ? -1 : group;
        const root = typeof ref === 'number' ? ref : ref ? ref[0] : this.synthetic.push(poi) - 1;
        const child = Array.isArray(ref) ? ref[1] : -1;
        const sprite = this.sprites.index(spriteKey);
        if (poi.spellSpawnY !== undefined)
          this.loose.push({ item, row: this.stream?.length ?? this.coordinates.length / 6 });
        if (this.stream) this.stream.ordinary(item, sourceGroup, root, child, sprite, patch);
        else {
          this.references.push(pw, sourceGroup, root, child, sprite, patch);
          this.coordinates.push(osdX, osdY, w, h, poi.x, poi.y);
        }
      }
    };
  }
  settleCards(floor: Floor) {
    for (const { item, row } of this.loose) {
      const dy = settleCard(item, floor);
      if (!dy) continue;
      if (this.stream) this.stream.shiftCard(row, dy);
      else {
        this.coordinates[row * 6 + 1] += dy;
        this.coordinates[row * 6 + 5] += dy;
      }
    }
    const count = this.loose.length;
    this.loose.length = 0;
    return count;
  }
  positionView(coordinates: Float64Array, references: Int32Array) {
    return { coordinates, references, sprites: this.sprites.values, patches: this.patches.values };
  }
  finish(groups: PackedMarkers['groups'], bounds: PackedMarkers['bounds']): PackedMarkers {
    return { groups, bounds, coordinates: this.stream?.coordinates() ?? new Float64Array(this.coordinates),
      references: this.stream?.references() ?? new Int32Array(this.references),
      sprites: this.sprites.values, patches: this.patches.values, synthetic: this.synthetic };
  }
}

/** Canvases and GPU batches read numeric fields directly. A click only
 * needs one full marker, including any position or label overrides. */
export interface MarkerTable {
  count: number;
  maxDimension: number;
  spriteCapacity: number;
  coordinates: Float64Array;
  references: Int32Array;
  sprites: PackedMarkers['sprites'];
  rotated: Uint8Array;
  at(index: number): MarkerItem | undefined;
  matching(predicate: (poi: POI) => boolean): MarkerItem[];
}

function sourcePOI(packed: PackedMarkers, groups: Groups, row: number) {
  const ref = packed.references;
  const group = ref[row + 1], root = ref[row + 2], child = ref[row + 3];
  const poi = group === -1 ? packed.synthetic[root] : groups[group]?.[1][root];
  return child === -1 ? poi : poi?.items?.[child];
}

export async function restoreMarkers(packed: PackedMarkers, groups: Groups, checkpoint: () => Promise<void> | undefined) {
  if (packed.groups.length !== groups.length || packed.groups.some(([key, length], i) =>
    key !== groups[i][0] || length !== groups[i][1].length)) throw new Error('Marker groups differ from the generated world');
  const { coordinates, references, sprites, patches } = packed;
  if (!(coordinates instanceof Float64Array) || !(references instanceof Int32Array) ||
      references.length !== coordinates.length || references.length % 6 || !Array.isArray(sprites) ||
      !Array.isArray(patches) || !Array.isArray(packed.synthetic) || !(packed.bounds?.data instanceof ArrayBuffer))
    throw new Error('Malformed marker records');
  const count = references.length / 6;
  const rotated = new Uint8Array(count);
  let maxDimension = 0, spriteCapacity = 0;
  // Check all references before adoption. A corrupt hit must fall back while
  // the uncached projection path still owns this generation.
  for (let i = 0; i < references.length; i += 6) {
    if (!(i % (6 * 512))) {
      const pause = checkpoint(); if (pause) await pause;
    }
    const poi = sourcePOI(packed, groups, i);
    const key = sprites[references[i + 4]], patch = references[i + 5];
    if (!poi || (typeof key !== 'string' && !Array.isArray(key)) || patch < -1 || patch >= patches.length ||
        !Number.isFinite(coordinates[i]) || !Number.isFinite(coordinates[i + 1]) ||
        !Number.isFinite(coordinates[i + 2]) || !Number.isFinite(coordinates[i + 3]))
      throw new Error('Invalid marker reference');
    maxDimension = Math.max(maxDimension, coordinates[i + 2], coordinates[i + 3]);
    spriteCapacity += markerLayerCapacity(key);
    const extra = patch >= 0 ? patches[patch] : undefined;
    if (extra && Object.hasOwn(extra, 'isTaikasauva') ? extra.isTaikasauva : poi.isTaikasauva) rotated[i / 6] = 1;
  }

  let items: MarkerItem[] | undefined;
  const table: MarkerTable = { count, maxDimension, spriteCapacity, coordinates, references, sprites, rotated,
    matching(predicate) {
      // Only matches and markers with overrides need a complete MarkerItem.
      const found: MarkerItem[] = [];
      for (let i = 0; i < count; ++i) {
        const row = i * 6;
        const poi = references[row + 5] < 0 ? sourcePOI(packed, groups, row) : table.at(i)!.poi;
        if (predicate(poi)) found.push(table.at(i)!);
      }
      return found;
    },
    at(index) {
      if (!Number.isInteger(index) || index < 0 || index >= count) return;
      if (items?.[index]) return items[index];
      const i = index * 6, patch = references[i + 5];
      let poi = sourcePOI(packed, groups, i);
      if (patch >= 0) poi = { ...poi, ...patches[patch], x: coordinates[i + 4], y: coordinates[i + 5] };
      items ??= new Array<MarkerItem>(count);
      return items[index] = { poi, pw: references[i], spriteKey: sprites[references[i + 4]],
        osdX: coordinates[i], osdY: coordinates[i + 1], w: coordinates[i + 2], h: coordinates[i + 3] };
    },
  };
  let complete = false;
  return { table, bounds: packed.bounds, get items(): MarkerItem[] {
    // Export, legacy bakes and whole-map filters still accept a plain array.
    if (!complete) {
      items ??= new Array<MarkerItem>(count);
      for (let i = 0; i < count; ++i) table.at(i);
      complete = true;
    }
    return items!;
  } };
}
