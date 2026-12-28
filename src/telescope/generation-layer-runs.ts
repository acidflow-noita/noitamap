/** Storage for the raw RGB Wang layers. Every run is one unsigned word:
 * RGB in the low three bytes, count minus one in the high byte. Runs never
 * cross a layer boundary, and the four extra Wang rows stay byte-exact. */
export type GenerationLayer = { buffer: ArrayBuffer | null; width?: number; mapH?: number };
export type LayerRuns = { lengths: Int32Array; chunks: Uint32Array[]; checksum: number };

const PIXELS = 180_000;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_LAYERS = 8192;
const MIN_BYTES = 256 * 1024;
const initial = 0x811c9dc5;
const mix = (hash: number, word: number) => Math.imul(hash ^ word, 0x01000193) >>> 0;

function matchesSize(layer: GenerationLayer, bytes: number) {
  const { width = 0, mapH = 0 } = layer;
  return Number.isSafeInteger(width) && width > 0 && Number.isSafeInteger(mapH) && mapH > 0 &&
    bytes === width * (mapH + 4) * 3;
}

/** Encode at most one small slice alongside each placement page. If time
 * runs out, there is little repetition, or the source shape is unfamiliar,
 * keep the original header with its ordinary buffers. */
export function startLayerPacking(layers?: GenerationLayer[]) {
  if (!layers?.length || layers.length > MAX_LAYERS) return;
  const lengths = new Int32Array(layers.length);
  const seen = new Set<ArrayBuffer>(), rgb: Uint8Array[] = [];
  let bytes = 0, checksum = initial;
  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    if (!layer) return;
    const buffer = layer.buffer;
    if (buffer !== null) {
      if (!(buffer instanceof ArrayBuffer) || seen.has(buffer) || !matchesSize(layer, buffer.byteLength)) return;
      bytes += buffer.byteLength;
      if (bytes > MAX_BYTES) return;
      seen.add(buffer);
      lengths[i] = buffer.byteLength;
      rgb.push(new Uint8Array(buffer));
    }
    checksum = mix(checksum, lengths[i]);
  }
  if (bytes < MIN_BYTES) return;
  const scratch = new Uint32Array(Math.min(bytes / 3, PIXELS));
  const chunks: Uint32Array[] = [];
  let index = 0, cursor = 0, used = lengths.byteLength;
  return (): LayerRuns | undefined => {
    if (index >= rgb.length) return;
    let remaining = PIXELS, written = 0;
    while (remaining && index < rgb.length) {
      const data = rgb[index];
      const end = Math.min(cursor + remaining * 3, data.length);
      remaining -= (end - cursor) / 3;
      while (cursor < end) {
        const start = cursor, limit = Math.min(end, cursor + 256 * 3);
        const r = data[cursor++], g = data[cursor++], b = data[cursor++];
        while (cursor < limit && data[cursor] === r && data[cursor + 1] === g && data[cursor + 2] === b) cursor += 3;
        const word = r | (g << 8) | (b << 16) | (((cursor - start) / 3 - 1) << 24);
        checksum = mix(checksum, word);
        scratch[written++] = word;
      }
      if (cursor === data.length) { index++; cursor = 0; }
    }
    used += written * 4;
    if (used > bytes / 2) { index = rgb.length; return; }
    chunks.push(scratch.slice(0, written));
    if (index === rgb.length) return { lengths, chunks, checksum };
  };
}

/** A finished layout worker can produce all chunks in one turn. Keep the
 * same chunk boundaries and format as the page-by-page storage writer. */
export function packLayoutRuns(layers: GenerationLayer[]) {
  const advance = startLayerPacking(layers);
  if (!advance) return;
  for (let offset = 0; offset < MAX_BYTES; offset += PIXELS * 3) {
    const runs = advance();
    if (runs) return runs;
  }
}

/** Expand independent buffers in page-sized turns. Check sizes before any
 * allocation, then validate each block and the checksum before publication. */
export function startLayerRestore(layers: GenerationLayer[] | undefined, runs: LayerRuns | undefined,
  pages: number, fits?: (part: unknown) => boolean) {
  if (!runs || !Array.isArray(layers) || !layers.length || layers.length > MAX_LAYERS) return;
  const { lengths, chunks } = runs;
  if (!(lengths instanceof Int32Array) || lengths.length !== layers.length || !Array.isArray(chunks)) return;
  let bytes = 0, checksum = initial;
  for (let i = 0; i < layers.length; ++i) {
    const size = lengths[i], layer = layers[i];
    if (layer?.buffer !== null || (size && !matchesSize(layer, size))) return;
    bytes += size;
    if (bytes > MAX_BYTES) return;
    checksum = mix(checksum, size);
  }
  if (bytes < MIN_BYTES || chunks.length !== Math.ceil(bytes / (PIXELS * 3)) || chunks.length > pages) return;
  let chunk = 0, index = 0, position = 0;
  let unfinished: Uint8Array | undefined;
  return () => {
    if (chunk === chunks.length) return true;
    const words = chunks[chunk++];
    // The buffered layer can span two pages. Keep the hot cursor and
    // checksum local and carry them forward once per decoded chunk.
    let output = unfinished, cursor = position, hash = checksum;
    if (!(words instanceof Uint32Array) || !words.length || words.length > PIXELS) return false;
    const size = Math.min(bytes, PIXELS * 3);
    let remaining = size;
    for (let i = 0; i < words.length; ++i) {
      if (!output || cursor === output.length) {
        while (index < lengths.length && lengths[index] === 0) index++;
        if (index >= lengths.length) return false;
        const buffer = new ArrayBuffer(lengths[index]);
        if (fits && !fits(buffer)) return false;
        layers[index++].buffer = buffer;
        output = new Uint8Array(buffer);
        cursor = 0;
      }
      const word = words[i], count = 3 * ((word >>> 24) + 1), end = cursor + count;
      if (end > output.length || count > remaining) return false;
      remaining -= count;
      hash = mix(hash, word);
      const rgb = word & 0xffffff;
      if (!rgb) { cursor = end; continue; } // New buffers are zero-filled.
      if (rgb === 0xffffff && count >= 120) {
        output.fill(255, cursor, end);
        cursor = end;
        continue;
      }
      // Most nonempty runs hold one RGB triple.
      const r = rgb & 255, g = (rgb >>> 8) & 255, b = rgb >>> 16;
      do {
        output[cursor] = r; output[cursor + 1] = g; output[cursor + 2] = b;
        cursor += 3;
      } while (cursor < end);
    }
    unfinished = output;
    position = cursor;
    checksum = hash;
    bytes -= size;
    return remaining === 0 && (bytes > 0 || checksum === runs.checksum);
  };
}
