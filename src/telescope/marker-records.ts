import type { MarkerItem } from './marker-projection';
import type { POI } from './telescope-adapter';
import type { indexMarkerBounds } from './marker-bounds';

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
  const keys = new Map<string, number>(), values: T[] = [];
  return { values, index(value: T) {
    const key = JSON.stringify(value);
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
  private synthetic: POI[] = [];
  append(items: MarkerItem[], group: number, offset: number, roots: POI[], origins?: WeakMap<POI, POI>) {
    const refs = new Map<POI, [number, number]>();
    roots.forEach((poi, i) => {
      refs.set(poi, [offset + i, -1]);
      if (Array.isArray(poi.items)) poi.items.forEach((child: POI, j: number) => refs.set(child, [offset + i, j]));
    });
    for (const { poi, pw, osdX, osdY, w, h, spriteKey } of items) {
      const source = origins?.get(poi) ?? poi, ref = refs.get(source);
      let patch = -1;
      if (ref && source !== poi) {
        const extra: Patch = {};
        for (const key of Object.keys(poi)) if (key !== 'x' && key !== 'y' && poi[key] !== source[key]) extra[key] = poi[key];
        patch = this.patches.index(extra);
      }
      const root = ref ? ref[0] : this.synthetic.push(poi) - 1;
      this.references.push(pw, ref ? group : -1, root, ref?.[1] ?? -1, this.sprites.index(spriteKey), patch);
      this.coordinates.push(osdX, osdY, w, h, poi.x, poi.y);
    }
  }
  finish(groups: PackedMarkers['groups'], bounds: PackedMarkers['bounds']): PackedMarkers {
    return { groups, bounds, coordinates: new Float64Array(this.coordinates), references: new Int32Array(this.references),
      sprites: this.sprites.values, patches: this.patches.values, synthetic: this.synthetic };
  }
}

export async function restoreMarkers(packed: PackedMarkers, groups: Groups, checkpoint: () => Promise<void> | undefined) {
  if (packed.groups.length !== groups.length || packed.groups.some(([key, length], i) =>
    key !== groups[i][0] || length !== groups[i][1].length)) throw new Error('Marker groups differ from the generated world');
  const { coordinates, references } = packed;
  const items: MarkerItem[] = [];
  for (let i = 0; i < references.length; i += 6) {
    const pause = checkpoint(); if (pause) await pause;
    const group = references[i + 1], root = references[i + 2], child = references[i + 3], patch = references[i + 5];
    let poi = group < 0 ? packed.synthetic[root] : groups[group][1][root];
    if (child >= 0) poi = poi.items[child];
    if (patch >= 0) poi = { ...poi, ...packed.patches[patch], x: coordinates[i + 4], y: coordinates[i + 5] };
    items.push({ poi, pw: references[i], spriteKey: packed.sprites[references[i + 4]],
      osdX: coordinates[i], osdY: coordinates[i + 1], w: coordinates[i + 2], h: coordinates[i + 3] });
  }
  return { items, bounds: packed.bounds };
}
