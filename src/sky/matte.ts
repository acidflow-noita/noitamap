export const CHUNK = 512;
export const COARSE_STEP = 16;
export const coarseLevels = 1365; // (512/16)^2 + 16^2 + 8^2 + 4^2 + 2^2 + 1

/** Average the native binary coverage exactly once at each DZI level. */
export function alphaLevels(bits: Uint8Array) {
  const levels: Uint8Array[] = [];
  let size = CHUNK;
  let counts = new Uint32Array(size * size);
  for (let i = 0; i < counts.length; i++)
    counts[i] = (bits[i >>> 3] >>> (i & 7)) & 1;
  let area = 1;
  for (;;) {
    const alpha = new Uint8Array(counts.length);
    for (let i = 0; i < counts.length; i++)
      alpha[i] = Math.round((255 * counts[i]) / area);
    levels.push(alpha);
    if (size === 1) return levels;
    const half = size / 2,
      next = new Uint32Array(half * half);
    for (let y = 0; y < half; y++)
      for (let x = 0; x < half; x++) {
        const i = y * 2 * size + 2 * x;
        next[y * half + x] =
          counts[i] + counts[i + 1] + counts[i + size] + counts[i + size + 1];
      }
    size = half;
    area *= 4;
    counts = next;
  }
}

// A fine DZI sample spans 1, 2, 4 or 8 native pixels per axis. Each
// horizontal group fits in one source byte. Count native bits directly,
// then round coverage once, just like alphaLevels. The coarse levels
// already live in the directory and never need to be recomputed here.
const popcount = new Uint8Array(256);
for (let i = 1; i < 256; ++i) popcount[i] = popcount[i >> 1] + (i & 1);

function fineLevel(bits: Uint8Array, step: number) {
  if (step !== 1 && step !== 2 && step !== 4 && step !== 8)
    return alphaLevels(bits)[Math.log2(step)];
  const size = CHUNK / step;
  const alpha = new Uint8Array(size * size);
  if (step === 1) {
    for (let i = 0; i < alpha.length; ++i)
      alpha[i] = ((bits[i >>> 3] >>> (i & 7)) & 1) * 255;
    return alpha;
  }
  const stride = CHUNK / 8, mask = (1 << step) - 1;
  const opacity = Uint8Array.from({ length: step * step + 1 },
    (_, count) => Math.round(255 * count / (step * step)));
  let next = 0;
  for (let y = 0; y < CHUNK; y += step) {
    for (let x = 0; x < stride; ++x) {
      const start = y * stride + x;
      for (let shift = 0; shift < 8; shift += step) {
        let count = 0;
        for (let row = 0; row < step; ++row)
          count += popcount[(bits[start + row * stride] >>> shift) & mask];
        alpha[next++] = opacity[count];
      }
    }
  }
  return alpha;
}

export interface MatteRect {
  x: number;
  y: number;
  width: number;
  height: number;
  step: number;
}

/** SKM2 uses 0 and 1 for constant chunks. Higher IDs point to one
 * independently deflated silhouette and its prefiltered overview. */
export function skyHeader(buffer: ArrayBuffer) {
  const header = new DataView(buffer);
  if (header.getUint32(0) !== 0x534b4d32) throw Error("Unknown sky matte");
  const cols = header.getUint32(12, true);
  const rows = header.getUint32(16, true);
  const count = header.getUint32(20, true);
  const dir = new Uint16Array(buffer, 24, cols * rows);
  const offsets = new DataView(buffer, 24 + dir.byteLength, (count + 1) * 4);
  return { header, cols, rows, count, dir, offsets };
}

export function skyDirectory(buffer: ArrayBuffer) {
  const info = skyHeader(buffer);
  const { offsets, count } = info;
  const coarse = new Uint8Array(buffer, offsets.byteOffset + offsets.byteLength, count * coarseLevels);
  if (coarse.byteOffset + coarse.byteLength !== buffer.byteLength) throw Error("Incomplete sky matte");
  return { ...info, coarse };
}

export class SkyMatte {
  readonly left: number;
  readonly top: number;
  readonly cols: number;
  readonly rows: number;
  private readonly dir: Uint16Array;
  private readonly offsets: DataView;
  private readonly coarse: Uint8Array;
  private compressed?: Promise<Uint8Array<ArrayBuffer>>;
  private retryFineAfter = 0;
  private fine = new Map<number, Promise<(step: number) => Uint8Array>>();

  constructor(
    buffer: ArrayBuffer,
    private readFine: () => Promise<ArrayBuffer>,
    private readStripRecord?: (record: number) => Promise<Uint8Array<ArrayBuffer>>,
  ) {
    const { header, cols, rows, dir, offsets, coarse } = skyDirectory(buffer);
    this.left = header.getInt32(4, true);
    this.top = header.getInt32(8, true);
    this.cols = cols;
    this.rows = rows;
    this.dir = dir;
    this.offsets = offsets;
    this.coarse = coarse;
  }

  private async silhouette(record: number) {
    if (this.readStripRecord) {
      try {
        return await this.readStripRecord(record);
      } catch {
        // A missing or invalid strip switches this worker to the original
        // archive. Concurrent callers still share a single fallback request.
        this.readStripRecord = undefined;
      }
    }
    if (this.retryFineAfter && Date.now() >= this.retryFineAfter) {
      this.compressed = undefined;
      this.retryFineAfter = 0;
    }
    this.compressed ??= this.readFine()
      .then((bytes) => {
        if (bytes.byteLength !== this.offsets.getUint32(this.offsets.byteLength - 4, true))
          throw Error("Incomplete sky silhouettes");
        return new Uint8Array(bytes);
      })
      .catch((error) => {
        // Share failures across the batch until the viewer retries the tiles.
        this.retryFineAfter = Date.now() + 1000;
        throw error;
      });
    const start = this.offsets.getUint32(record * 4, true);
    const end = this.offsets.getUint32((record + 1) * 4, true);
    return (await this.compressed).subarray(start, end);
  }

  private levels(record: number) {
    let result = this.fine.get(record);
    if (result) this.fine.delete(record);
    else {
      result = this.silhouette(record)
        .then((zipped) => {
          const stream = new Blob([zipped])
            .stream()
            .pipeThrough(new DecompressionStream("deflate"));
          return new Response(stream).arrayBuffer();
        })
        .then((bytes) => {
          if (bytes.byteLength !== (CHUNK * CHUNK) / 8)
            throw Error("Invalid sky silhouette");
          const bits = new Uint8Array(bytes);
          const levels: Uint8Array[] = [];
          return (step: number) => levels[step] ??= fineLevel(bits, step);
        })
        .catch((error) => {
          this.fine.delete(record);
          throw error;
        });
    }
    this.fine.set(record, result);
    // 32 KiB of source bits plus at most 340 KiB of requested levels.
    // Keep retained coverage below 4 MiB even after visiting every level.
    if (this.fine.size > 11) this.fine.delete(this.fine.keys().next().value!);
    return result;
  }

  /** Capture DZI origins are chunk-aligned. Reduced levels can span several
   * chunks per output sample, including the boundary with protected terrain. */
  async raster(rect: MatteRect): Promise<Uint8Array | null> {
    const { width, height, step } = rect;
    const x = rect.x - this.left,
      y = rect.y - this.top;
    const x0 = Math.max(0, Math.floor(x / CHUNK)),
      y0 = Math.max(0, Math.floor(y / CHUNK));
    const x1 = Math.min(this.cols, Math.ceil((x + width * step) / CHUNK));
    const y1 = Math.min(this.rows, Math.ceil((y + height * step) / CHUNK));
    const out = new Uint8Array(width * height);
    const sums = step > CHUNK ? new Uint32Array(out.length) : null;
    // A close tile touches several compressed masks, including those at
    // the one-pixel overlap. Decode those together, and share promises for
    // duplicates. Keep larger weather and overview requests streaming.
    const ready = new Map<number, (step: number) => Uint8Array>();
    if (step < COARSE_STEP && (x1 - x0) * (y1 - y0) <= 16) {
      const ids = new Set<number>();
      for (let cy = y0; cy < y1; cy++) for (let cx = x0; cx < x1; cx++) {
        const id = this.dir[cy * this.cols + cx];
        if (id > 1) ids.add(id);
      }
      if (ids.size) await Promise.all(Array.from(ids, async id => {
        ready.set(id, await this.levels(id - 2));
      }));
    }
    let inside = false;
    for (let cy = y0; cy < y1; cy++)
      for (let cx = x0; cx < x1; cx++) {
        const id = this.dir[cy * this.cols + cx];
        if (!id) continue;
        inside = true;
        const dx = (cx * CHUNK - x) / step,
          dy = (cy * CHUNK - y) / step;
        if (sums) {
          sums[Math.floor(dy) * width + Math.floor(dx)] +=
            id === 1 ? 255 : this.coarse[(id - 1) * coarseLevels - 1];
          continue;
        }
        const size = CHUNK / step,
          a = Math.max(0, dx),
          b = Math.min(width, dx + size);
        const first = Math.max(0, dy),
          last = Math.min(height, dy + size);
        let plane: Uint8Array | undefined;
        if (id > 1) {
          if (step < COARSE_STEP)
            plane = (ready.get(id) ?? await this.levels(id - 2))(step);
          else {
            // Sum of all subsequent 4:1 mip areas, including the current one.
            const end = (id - 1) * coarseLevels,
              start = end - (4 * size * size - 1) / 3;
            plane = this.coarse.subarray(start, start + size * size);
          }
        }
        for (let j = first; j < last; j++) {
          const dest = j * width + a,
            src = (j - dy) * size + a - dx;
          if (plane) out.set(plane.subarray(src, src + b - a), dest);
          else out.fill(255, dest, dest + b - a);
        }
      }
    if (!inside) return null;
    if (sums) {
      const chunks = (step / CHUNK) ** 2;
      for (let i = 0; i < out.length; i++)
        out[i] = Math.round(sums[i] / chunks);
    }
    return out.some(Boolean) ? out : null;
  }
}
