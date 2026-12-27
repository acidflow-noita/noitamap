/** A worker-local view of the offsets in a native enemy placement.
 * The scanner only annotates the parent before it hands the group to the
 * worker encoder. Keep child objects out of that round trip. */
export class ProjectedMembers {
  constructor(readonly entity: string, readonly length: number,
    readonly offsets: Float32Array, readonly start: number) {}

  expand(x: number, y: number) {
    const items = new Array(this.length);
    for (let j = 0; j < this.length; j++) {
      const delta = this.offsets[this.start + j];
      items[j] = { type: 'entity', entity: this.entity, x: x + 5 + delta, y: y + 5 + delta };
    }
    return items;
  }
}

/** A compiled Regular worker owns these rows until encodeInventory. The
 * corrections may annotate an enemy's source coordinates, but otherwise
 * only inspect its type. Keep the placement and its offsets in one record.
 * A page that cannot be packed still gets the ordinary public object. */
export class InventoryEnemies extends ProjectedMembers {
  readonly type = 'enemies';
  originalBiome?: string;
  originalX?: number;
  originalY?: number;

  constructor(entity: string, length: number, offsets: Float32Array, start: number,
    readonly x: number, readonly y: number, readonly biome: string) {
    super(entity, length, offsets, start);
  }

  // A second reference must follow the same alias-preserving raw path as a
  // duplicate public POI. Do not retain the page or its large buffers.
  #page?: object;
  claim(page: object) {
    if (this.#page === page) return false;
    this.#page = page;
    return true;
  }

  materialize() {
    const { type, x, y, biome, originalBiome, originalX, originalY } = this;
    const items = this.expand(x, y);
    return originalBiome === undefined ? { type, items, x, y, biome }
      : { type, items, x, y, biome, originalBiome, originalX, originalY };
  }
}
