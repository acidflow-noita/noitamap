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
