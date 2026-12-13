export interface ScenePixelRuns {
  width: number;
  height: number;
  clamped: boolean;
  encoding: 'rgba' | 'runs';
  bytes: Uint8Array;
}

/** Store material pixels after the fork's normal transparency/spawn cleanup.
 * Keep runs compressed in memory until this particular scene is requested. */
export function encodeScenePixelRuns(
  pixels: Uint8Array | Uint8ClampedArray, width: number, height: number,
): ScenePixelRuns {
  const size = pixelBytes(width, height);
  if (pixels.byteLength !== size) throw new Error('Scene pixel dimensions differ');
  const input = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const runs = new Uint8Array(size), output = new DataView(runs.buffer);
  let at = 0, start = 0;
  while (start < size) {
    const color = input.getUint32(start, true);
    let end = start + 4;
    while (end < size && input.getUint32(end, true) === color) end += 4;
    if (at + 8 >= size) return { width, height, clamped: pixels instanceof Uint8ClampedArray,
      encoding: 'rgba', bytes: new Uint8Array(pixels) };
    output.setUint32(at, (end - start) / 4, true);
    output.setUint32(at + 4, color, true);
    at += 8; start = end;
  }
  return { width, height, clamped: pixels instanceof Uint8ClampedArray,
    encoding: 'runs', bytes: runs.slice(0, at) };
}

function pixelBytes(width: number, height: number): number {
  const size = width * height * 4;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < 1 || height < 1 || !Number.isSafeInteger(size) || size > 128 * 1024 * 1024)
    throw new Error('Invalid scene pixel dimensions');
  return size;
}

export function decodeScenePixelRuns(record: ScenePixelRuns): Uint8Array | Uint8ClampedArray {
  const size = pixelBytes(record.width, record.height);
  if (!(record.bytes instanceof Uint8Array) || typeof record.clamped !== 'boolean')
    throw new Error('Invalid prepared scene pixels');
  const result = record.clamped ? new Uint8ClampedArray(size) : new Uint8Array(size);
  if (record.encoding === 'rgba') {
    if (record.bytes.byteLength !== size) throw new Error('Truncated scene pixels');
    result.set(record.bytes);
  } else if (record.encoding === 'runs') {
    if (record.bytes.byteLength % 8) throw new Error('Truncated scene pixel run');
    const input = new DataView(record.bytes.buffer, record.bytes.byteOffset, record.bytes.byteLength);
    const words = new Uint32Array(result.buffer);
    const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
    let offset = 0;
    for (let i = 0; i < input.byteLength; i += 8) {
      const length = input.getUint32(i, true), color = input.getUint32(i + 4, littleEndian);
      if (!length || offset + length > words.length) throw new Error('Scene pixel run exceeds its image');
      words.fill(color, offset, offset + length);
      offset += length;
    }
    if (offset !== words.length) throw new Error('Incomplete scene pixels');
  } else throw new Error('Unknown scene pixel encoding');
  return result;
}

type MaskedRuns = ScenePixelRuns & { bits: Uint8Array; airBits: Uint8Array };

/** Pack the existing material and force-air masks into a lossless RGBA palette.
 * Separate index and length streams compress better than interleaved pairs.
 * Leave incompatible scenes in the ordinary run+mask format. */
export function packMaskedRuns(scene: MaskedRuns) {
  const { bytes: runs, bits, airBits } = scene;
  if (!(runs instanceof Uint8Array) || !(bits instanceof Uint8Array) || !(airBits instanceof Uint8Array)) return;
  const count = pixelBytes(scene.width, scene.height) / 4, n = runs.byteLength / 8;
  if (!Number.isInteger(n) || !n || n > count / 2 || bits.length !== Math.ceil(count / 8)
    || bits.length !== airBits.length) return;
  if (count % 8 && (bits[bits.length - 1] | airBits[bits.length - 1]) >> (count % 8)) return;
  const input = new DataView(runs.buffer, runs.byteOffset, runs.byteLength);
  const colors = new Map<number, number>(), flags = new Uint8Array(256);
  const indices = new Uint8Array(n), lengths = new Uint8Array(n * 5);
  const extended = new DataView(lengths.buffer);
  const maskAt = (p: number) => ((bits[p >> 3] >> (p & 7)) & 1) | (((airBits[p >> 3] >> (p & 7)) & 1) << 1);
  let at = 0, pixel = 0;
  for (let i = 0; i < n; i++) {
    const length = input.getUint32(i * 8, true), color = input.getUint32(i * 8 + 4, true);
    if (!length || pixel + length > count) return;
    const flag = maskAt(pixel);
    let index = colors.get(color);
    if (index === undefined) {
      if (flag === 3 || colors.size >= 256) return;
      index = colors.size;
      colors.set(color, index);
      flags[index] = flag;
    } else if (flags[index] !== flag) return;
    for (let p = pixel + 1; p < pixel + length; p++) if (maskAt(p) !== flag) return;
    indices[i] = index;
    if (length < 256) lengths[at++] = length;
    else {
      lengths[at++] = 0;
      extended.setUint32(at, length, true);
      at += 4;
    }
    pixel += length;
  }
  if (pixel !== count) return;
  const start = 5 + colors.size * 5;
  const bytes = new Uint8Array(start + n + at), output = new DataView(bytes.buffer);
  output.setUint32(0, n, true);
  bytes[4] = colors.size - 1;
  for (const [color, index] of colors) {
    output.setUint32(5 + 5 * index, color, true);
    bytes[9 + 5 * index] = flags[index];
  }
  bytes.set(indices, start);
  bytes.set(lengths.subarray(0, at), start + n);
  return { ...scene, encoding: 'palette-runs', bytes, bits: undefined, airBits: undefined };
}

function setRange(bits: Uint8Array, first: number, end: number) {
  const a = first >> 3, b = (end - 1) >> 3;
  if (a === b) bits[a] |= ((1 << (end - first)) - 1) << (first & 7);
  else {
    bits[a] |= 255 << (first & 7);
    if (b > a + 28) bits.fill(255, a + 1, b);
    else for (let i = a + 1; i < b; i++) bits[i] = 255;
    bits[b] |= 255 >>> ((-end) & 7);
  }
}

// A zero length introduces a little-endian 32-bit length. Expand the masks
// without ever allocating an RGBA framebuffer for an unrequested scene.
function expandPalette(source: Uint8Array, input: DataView, start: number, n: number, count: number,
  palette: Uint32Array, bits: Uint8Array, air: Uint8Array, out: DataView) {
  let at = start + n, pixel = 0;
  for (let i = 0; i < n; i++) {
    const index = source[start + i];
    let length = source[at++];
    if (!length) {
      if (at + 4 > source.byteLength) throw Error('Truncated scene run');
      length = input.getUint32(at, true);
      if (length < 256) throw Error('Invalid scene run');
      at += 4;
    }
    const end = pixel + length;
    if (end > count || index >= palette.length) throw Error('Palette run exceeds its image');
    const flag = source[9 + index * 5];
    if (flag) setRange(flag === 1 ? bits : air, pixel, end);
    out.setUint32(i * 8, length, true);
    out.setUint32(i * 8 + 4, palette[index], true);
    pixel = end;
  }
  if (pixel !== count || at !== source.byteLength) throw Error('Incomplete palette scene');
}

/** Restore the original run bytes and both bitmaps once per shared block.
 * Empty masks of equal dimensions share their storage, as in older packs. */
export function restoreMaskedRuns(data: Record<string, any>) {
  const seen = new Map<Uint8Array, { count: number; bytes: Uint8Array; bits: Uint8Array; airBits: Uint8Array }>();
  const blank = new Map<number, Uint8Array>();
  function empty(size: number) {
    let value = blank.get(size);
    if (!value) blank.set(size, value = new Uint8Array(size));
    return value;
  }
  for (const scene of Object.values(data)) {
    if (scene?.encoding !== 'palette-runs') continue;
    const source = scene.bytes, count = pixelBytes(scene.width, scene.height) / 4;
    if (!(source instanceof Uint8Array) || source.byteLength < 12 || typeof scene.clamped !== 'boolean')
      throw Error('Invalid palette scene');
    let record = seen.get(source);
    if (!record) {
      const input = new DataView(source.buffer, source.byteOffset, source.byteLength);
      const n = input.getUint32(0, true), colors = 1 + source[4], start = 5 + 5 * colors;
      if (!n || n > count / 2 || start + n * 2 > source.byteLength) throw Error('Invalid palette length');
      let masks = 0;
      const palette = new Uint32Array(colors);
      for (let i = 0; i < colors; i++) {
        const flag = source[9 + 5 * i];
        if (flag > 2) throw Error('Invalid palette flags');
        masks |= flag;
        palette[i] = input.getUint32(5 + 5 * i, true);
      }
      const size = Math.ceil(count / 8), airStart = 8 * n + (masks & 1 ? size : 0);
      const buffer = new ArrayBuffer(airStart + (masks & 2 ? size : 0));
      const bytes = new Uint8Array(buffer, 0, n * 8);
      const bits = masks & 1 ? new Uint8Array(buffer, n * 8, size) : empty(size);
      const airBits = masks & 2 ? new Uint8Array(buffer, airStart, size) : empty(size);
      expandPalette(source, input, start, n, count, palette, bits, airBits, new DataView(buffer));
      record = { count, bytes, bits, airBits };
      seen.set(source, record);
    }
    if (record.count !== count) throw Error('Palette image dimensions changed');
    scene.bytes = record.bytes;
    scene.bits = record.bits;
    scene.airBits = record.airBits;
    scene.encoding = 'runs';
  }
}
