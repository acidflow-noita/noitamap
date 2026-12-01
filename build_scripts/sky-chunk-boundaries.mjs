import { setRange } from "../src/sky/mask.ts";

// Join native black components across the edges of the capture tiles. Only
// pending boundary spans are retained. Never allocate a world-sized image.
export class SkyChunkBoundaries {
  parents = [0, 1]; // 0 is blocked, 1 is confirmed outdoor air

  root(id) {
    while (id !== this.parents[id]) {
      this.parents[id] = this.parents[this.parents[id]];
      id = this.parents[id];
    }
    return id;
  }

  constructor(size) {
    this.size = size;
  }

  record(chunk, spans, witnessed) {
    const size = this.size;
    const id = witnessed ? 1 : this.parents.length;
    if (!witnessed) {
      this.parents.push(id);
      chunk.pending.push({ id, spans: spans.slice() });
    }
    const edges = chunk.edges ??= new Uint32Array(4 * size);
    for (let i = 0; i < spans.length; i += 2) {
      const row = Math.floor(spans[i] / size);
      const start = spans[i] - row * size, end = spans[i + 1] - row * size;
      if (!row) edges.fill(id, start, end);                              // top
      if (row === size - 1) edges.fill(id, size + start, size + end);    // bottom
      if (!start) edges[2 * size + row] = id;                            // left
      if (end === size) edges[3 * size + row] = id;                      // right
    }
  }

  join(a, sideA, b, sideB) {
    if (!a || !b || (a === 1 && b === 1)) return;
    for (let i = 0; i < this.size; i++) {
      const left = a === 1 ? 1 : a.edges?.[sideA * this.size + i];
      const right = b === 1 ? 1 : b.edges?.[sideB * this.size + i];
      if (!left || !right || left === right) continue;
      const x = this.root(left), y = this.root(right);
      this.parents[Math.max(x, y)] = Math.min(x, y);
    }
  }

  resolve(chunks, columns) {
    for (let i = 0; i < chunks.length; i++) {
      if (i % columns) this.join(chunks[i - 1], 3, chunks[i], 2);
      if (i >= columns) this.join(chunks[i - columns], 1, chunks[i], 0);
    }
    for (const chunk of chunks) {
      if (typeof chunk === "number") continue;
      for (const { id, spans } of chunk.pending) {
        if (this.root(id) !== 1) continue;
        for (let i = 0; i < spans.length; i += 2)
          setRange(chunk.bits, spans[i], spans[i + 1]);
      }
    }
  }
}
