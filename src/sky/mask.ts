const group = 32; // 32 guide samples per 512 world pixels
const setBit = (bits: Uint8Array, i: number) => { bits[i >>> 3] |= 1 << (i & 7); };
const bitAt = (bits: Uint8Array, i: number) => (bits[i >>> 3] >>> (i & 7)) & 1;
export function setRange(bits: Uint8Array, start: number, end: number) {
  while (start < end && start % 8) setBit(bits, start++);
  bits.fill(255, start >>> 3, end >>> 3);
  for (let i = Math.max(start, end - end % 8); i < end; i++) setBit(bits, i);
}
const opaqueBlack = new Uint32Array(Uint8Array.of(0, 0, 0, 255).buffer)[0];
const templeNames = { 251: 'barren', 252: 'boss', 253: 'darkness', 254: 'potion_mimics' } as const;
export type SkyTempleName = typeof templeNames[keyof typeof templeNames];
export type SkyTempleRegion = Readonly<{ x: number; y: number; width: number; height: number; name: SkyTempleName }>;
type Temple = { name: SkyTempleName; u: number; v: number; width: number; cells: Uint8Array };

/** Exterior air in the displayed capture. Erased land is classified using
 * the populated capture, so a black coalmine does not become open sky. */
export class SkyGuide {
  readonly left: number;
  readonly top: number;
  readonly step: number;
  readonly width: number;
  readonly height: number;
  readonly templeRegions: readonly SkyTempleRegion[];
  private bits: Uint8Array;
  private removedLand: Uint8Array;
  private groups: Uint8Array;
  private stride: number;
  private temples = new Map<number, Temple>();
  private templeTop = Infinity;
  private templeBottom = -Infinity;
  constructor(data: ArrayBuffer) {
    const view = new DataView(data);
    if (view.getUint32(0) !== 0x534b5933) throw new Error('Invalid sky mask');
    this.left = view.getInt32(4, true); this.top = view.getInt32(8, true);
    this.step = view.getInt32(12, true);
    this.width = view.getInt32(16, true); this.height = view.getInt32(20, true);
    const fieldSize = this.width * this.height / 8;
    if (this.step !== 16 || this.width <= 0 || this.width % 8 || this.height <= 0 ||
        data.byteLength < 24 + 2 * fieldSize) throw new Error('Invalid sky mask dimensions');
    this.bits = new Uint8Array(data, 24, fieldSize);
    this.removedLand = new Uint8Array(data, 24 + fieldSize, fieldSize);
    this.stride = Math.ceil(this.width / group);
    this.groups = new Uint8Array(this.stride * Math.ceil(this.height / group));
    const rowBytes = this.width / 8;
    for (let y = 0; y < this.height; y++) {
      const row = y * rowBytes, dest = (y >>> 5) * this.stride;
      for (let x = 0; x < rowBytes; x++) {
        const byte = this.bits[row + x];
        this.groups[dest + (x >>> 2)] |= byte === 255 ? 1 : byte === 0 ? 2 : 3;
      }
    }
    // 0 = protected, 1 = mixed, 2 = wholly exterior. A coarse sky pixel
    // can span thousands of guide cells but only a few complete chunks.
    for (let i = 0; i < this.groups.length; i++) {
      const flags = this.groups[i];
      this.groups[i] = flags === 1 ? 2 : flags === 3 ? 1 : 0;
    }
    // One small, chunk-aligned record per captured sky temple and world.
    const regions: SkyTempleRegion[] = [];
    for (let p = 24 + 2 * fieldSize; p < data.byteLength;) {
      const u: number = (view.getInt32(p, true) - this.left) / this.step;
      const v: number = (view.getInt32(p + 4, true) - this.top) / this.step;
      const width = view.getUint16(p + 8, true), height = view.getUint16(p + 10, true);
      if (!width || !height || u % group || v % group || width % group || height % group ||
          u < 0 || v < 0 || u + width > this.width || v + height > this.height)
        throw new Error('Invalid temple mask dimensions');
      const name = templeNames[view.getUint8(p + 12) as keyof typeof templeNames];
      if (!name) throw new Error('Invalid sky temple biome');
      const cells = new Uint8Array(data, p + 13, width * height);
      const temple = {name, u, v, width, cells};
      regions.push({ x: this.left + u * this.step, y: this.top + v * this.step, width: width * this.step, height: height * this.step, name });
      for (let j = v; j < v + height; j += group) for (let i = u; i < u + width; i += group) {
        const block = (j >>> 5) * this.stride + (i >>> 5);
        this.temples.set(block, temple);
        this.groups[block] = 1;
      }
      this.templeTop = Math.min(this.templeTop, v);
      this.templeBottom = Math.max(this.templeBottom, v + height);
      p += 13 + cells.length;
    }
    this.templeRegions = regions;
  }

  private templeCell(u: number, v: number): number {
    if (v < this.templeTop || v >= this.templeBottom) return 0;
    const t = this.temples.get((v >>> 5) * this.stride + (u >>> 5));
    return t ? t.cells[(v - t.v) * t.width + u - t.u] : 0;
  }
  /** The biome at a world pixel, including air outside the temple drawing. */
  templeAt(x: number, y: number): SkyTempleName | undefined {
    const u = Math.floor((x - this.left) / this.step), v = Math.floor((y - this.top) / this.step);
    if (u < 0 || u >= this.width || v < this.templeTop || v >= this.templeBottom) return;
    return this.temples.get((v >>> 5) * this.stride + (u >>> 5))?.name;
  }
  intersects(x: number, y: number, width: number, height: number): boolean {
    if (width <= 0 || height <= 0) return false;
    const period = group * this.step;
    const firstX = Math.max(0, Math.floor((x - this.left - this.step) / period));
    const lastX = Math.min(this.stride, Math.ceil((x + width - this.left + this.step) / period));
    const firstY = Math.max(0, Math.floor((y - this.top - this.step) / period));
    const lastY = Math.min(Math.ceil(this.height / group), Math.ceil((y + height - this.top + this.step) / period));
    for (let row = firstY; row < lastY; row++) for (let col = firstX; col < lastX; col++)
      if (this.groups[row * this.stride + col]) return true;
    return false;
  }

  // 3 = authored opening, 2 = exterior witness, 1 = native silhouette, 0 = protected.
  classify(x: number, y: number, size: number): number {
    const u = Math.floor((x - this.left) / this.step), v = Math.floor((y - this.top) / this.step);
    if (u < 0 || u >= this.width || v < 0 || v >= this.height) return 0;
    if (size > this.step) {
      const endX = Math.ceil((x + size - this.left) / this.step), endY = Math.ceil((y + size - this.top) / this.step);
      if (endX > this.width || endY > this.height) return 0;
      let authored = false, exterior = true;
      for (let gy = v >>> 5; gy <= (endY - 1) >>> 5; gy++) {
        for (let gx = u >>> 5; gx <= (endX - 1) >>> 5; gx++) {
          const block = gy * this.stride + gx, state = this.groups[block];
          if (state === 2) continue;
          if (!state) return 0;
          const temple = this.temples.get(block);
          const x0 = Math.max(u, gx * group), x1 = Math.min(endX, (gx + 1) * group);
          const y0 = Math.max(v, gy * group), y1 = Math.min(endY, (gy + 1) * group);
          for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) {
            const cell = temple ? temple.cells[(j - temple.v) * temple.width + i - temple.u] : 0;
            if (cell === 2) return 0;
            if (cell === 1) authored = true;
            else if (!bitAt(this.bits, j * this.width + i)) {
              if (!temple) return 0;
              exterior = false;
            }
          }
        }
      }
      // The DZI pixel itself must still be entirely black to admit sky.
      return authored ? 3 : exterior ? 2 : 0;
    }
    const cell = this.templeCell(u, v);
    if (cell === 2) return 0;
    if (cell === 1) return 3;
    if (bitAt(this.bits, v * this.width + u)) return 2;
    // A coarse pixel containing a statue, its foliage or the player loses
    // the black air behind it when the DZI is downsampled. Let the native
    // silhouette decide connectivity throughout preserved scenery. Erased
    // land still needs an exterior witness from the populated capture.
    if (bitAt(this.removedLand, v * this.width + u)) return 0;
    return this.groups[(v >>> 5) * this.stride + (u >>> 5)] ? 1 : 0;
  }
}

/** Black is eligible if connected to the exterior, or to a known open
 * window in a temple. The capture supplies the fine silhouette in both cases. */
export function capturedSkyMask(guide: Pick<SkyGuide, 'classify'>, x: number, y: number, step: number,
  width: number, height: number, rgba: Uint8ClampedArray,
  onBoundary?: (spans: Int32Array, witnessed: boolean) => void) {
  if (rgba.length !== 4 * width * height) throw new Error('Invalid captured pixel buffer');
  const flags = new Uint8Array(width * height), bits = new Uint8Array(Math.ceil(flags.length / 8));
  const packed = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, flags.length) : null;
  const black = (n: number) => packed ? packed[n] === opaqueBlack :
    (rgba[4*n] | rgba[4*n + 1] | rgba[4*n + 2]) === 0 && rgba[4*n + 3] === 255;
  let hasOpening = false, hasWitness = false, eligible = 0;
  if (guide instanceof SkyGuide && step > 0 && step < guide.step) {
    // At native zoom the same 16 × 16 guide cell covers 256 capture pixels.
    // Query it once, while retaining every individual captured silhouette pixel.
    for (let j = 0; j < height;) {
      const wy = y + j * step, gy = Math.floor((wy - guide.top) / guide.step);
      const endY = Math.min(height, Math.ceil((guide.top + (gy + 1) * guide.step - y) / step));
      for (let i = 0; i < width;) {
        const wx = x + i * step, gx = Math.floor((wx - guide.left) / guide.step);
        const endX = Math.min(width, Math.ceil((guide.left + (gx + 1) * guide.step - x) / step));
        const value = guide.classify(wx, wy, step);
        if (value) {
          const previous = eligible;
          for (let row = j; row < endY; row++) for (let n = row * width + i, end = row * width + endX; n < end; n++)
            if (black(n)) { flags[n] = value; eligible++; }
          if (eligible !== previous && value >= 2) { hasWitness = true; if (value === 3) hasOpening = true; }
        }
        i = endX;
      }
      j = endY;
    }
  } else {
    for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
      const n = j * width + i;
      if (!black(n)) continue;
      const value = guide.classify(x + i * step, y + j * step, step);
      flags[n] = value;
      if (value) eligible++;
      if (value >= 2) hasWitness = true;
      if (value === 3) hasOpening = true;
    }
  }
  if (!eligible || (!onBoundary && (!hasWitness || eligible === flags.length))) {
    if (hasWitness) {
      bits.fill(255);
      if (flags.length % 8) bits[bits.length - 1] = (1 << (flags.length % 8)) - 1;
    }
    return { bits, width, height };
  }
  // Queue horizontal spans, two indices each. A row contains at most
  // ceil(width / 2) disjoint spans. Large open patches need one per row.
  const queue = new Int32Array(2 * Math.ceil(width / 2) * height);
  // Process one exterior-connected component at a time. A cropped sliver at
  // a tile edge may be fringe while its witness is farther inside the tile.
  const visit = (index: number, boundary = false) => {
    if (flags[index] === 0) return;
    let tail = 0, head = 0, witness = false;
    const enqueue = (n: number) => {
      const row = Math.floor(n / width) * width;
      let start = n;
      while (start > row && flags[start - 1]) start--;
      let end = start;
      while (end < row + width && flags[end]) {
        if (flags[end] >= 2) witness = true;
        flags[end++] = 0;
      }
      queue[tail++] = start;
      queue[tail++] = end;
      return end;
    };
    enqueue(index);
    while (head < tail) {
      const start = queue[head++], end = queue[head++];
      if (start >= width) for (let n = start - width; n < end - width;)
        n = flags[n] ? enqueue(n) : n + 1;
      if (end + width <= flags.length) for (let n = start + width; n < end + width;)
        n = flags[n] ? enqueue(n) : n + 1;
    }
    if (witness) for (let i = 0; i < tail; i += 2) setRange(bits, queue[i], queue[i + 1]);
    if (boundary && onBoundary) onBoundary(queue.subarray(0, tail), witness);
  };
  for (let i = 0; i < width; i++) { visit(i, true); visit((height - 1) * width + i, true); }
  for (let j = 1; j < height - 1; j++) { visit(j * width, true); visit((j + 1) * width - 1, true); }
  if (hasOpening) for (let n = 0; n < flags.length; n++) if (flags[n] === 3) visit(n);
  return { bits, width, height };
}
