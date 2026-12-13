/** The same lossless runs back the disk cache and the optional GPU upload. */
type Runs = {
  coverage: Uint32Array;
  materials: Uint16Array;
  runs: Uint16Array;
};
const SLOTS = 1024;
export const pairTextureWidth = SLOTS + 1;
export const pairStripeShift = 3;
const stripeWidth = 1 << pairStripeShift;
const EMPTY_RUN = 0x8000;
const MAX_COLUMNS = Math.trunc(70 * 512 / 10);
const MAX_CELLS = MAX_COLUMNS * Math.trunc(48 * 512 / 10);
const MAX_TEXTURE_WORDS = 16 * 1024 * 1024;

/** Zero runs span up to 32,768 cells, including gaps between claimed chunks.
 * Other tokens reference an exact pair of coverage bits and material code in
 * the low ten bits, with one to 32 repeats in the next five bits. */
export function encodeMaterialRuns(cov: Float32Array, mat: Uint16Array): Runs | undefined {
  if (!(cov instanceof Float32Array) || !(mat instanceof Uint16Array) ||
      !cov.length || cov.length !== mat.length || cov.length > MAX_CELLS) return;
  const raw = new Uint32Array(cov.buffer, cov.byteOffset, cov.length);
  const words = new Uint32Array(SLOTS), ids = new Uint16Array(SLOTS);
  // Bound scratch space. A noisy or high-cardinality grid keeps the older
  // claimed-span or dense representation without dropping any samples.
  const tokens = new Uint16Array(Math.ceil(raw.length / 8));
  let used = 0, at = 0;
  for (let i = 0; i < raw.length;) {
    if (at === tokens.length) return;
    const from = i, value = raw[i], id = mat[i++];
    if (!(value | id)) {
      const end = Math.min(raw.length, from + EMPTY_RUN);
      while (i < end && !(raw[i] | mat[i])) i++;
      tokens[at++] = EMPTY_RUN | (i - from - 1);
      continue;
    }
    const end = Math.min(raw.length, from + 32);
    while (i < end && raw[i] === value && mat[i] === id) i++;
    let slot = Math.imul(value ^ id, 0x9e3779b1) >>> 22;
    while (words[slot] !== value || ids[slot] !== id) {
      if (!(words[slot] | ids[slot])) {
        // Leave room for an empty slot to terminate every lookup.
        if (++used >= SLOTS) return;
        words[slot] = value;
        ids[slot] = id;
        break;
      }
      slot = (slot + 1) & (SLOTS - 1);
    }
    tokens[at++] = slot | ((i - from - 1) << 10);
  }
  return { coverage: words, materials: ids, runs: tokens.slice(0, at) };
}

function validRuns(packet: Runs, cells: number) {
  return Number.isInteger(cells) && cells > 0 && cells <= MAX_CELLS &&
    packet?.coverage instanceof Uint32Array && packet.coverage.length === SLOTS &&
    packet.materials instanceof Uint16Array && packet.materials.length === SLOTS &&
    packet.runs instanceof Uint16Array && packet.runs.length > 0 &&
    packet.runs.length <= Math.ceil(cells / 8);
}

export function decodeMaterialRuns(packet: Runs, cells: number) {
  if (!validRuns(packet, cells)) return;
  const { runs, coverage, materials } = packet;
  const raw = new Uint32Array(cells), mat = new Uint16Array(cells);
  let i = 0;
  for (let k = 0; k < runs.length; k++) {
    const token = runs[k];
    if (token >= EMPTY_RUN) {
      i += token - EMPTY_RUN + 1;
      continue;
    }
    const slot = token & (SLOTS - 1), word = coverage[slot], id = materials[slot];
    const end = i + (token >>> 10) + 1;
    if (!(word | id) || end > cells) return;
    // Leave untouched zero pages shared where only coverage was populated.
    if (!id) while (i < end) raw[i++] = word;
    else if (!word) while (i < end) mat[i++] = id;
    else while (i < end) { raw[i] = word; mat[i++] = id; }
  }
  if (i !== cells) return;
  return { cov: new Float32Array(raw.buffer), mat };
}

/** A world can contain hundreds of distinct material and coverage pairs.
 * Eight adjacent columns usually fit in one byte. Use local slot zero for
 * empty cells and retain the full-width format if any stripe overflows. */
function stripeTexture({ runs, coverage, materials }: Runs, cells: number, columns: number) {
  const stripes = Math.ceil(columns / stripeWidth);
  const width = 256, height = 2 * stripes;
  if (width * height * 4 >= cells) return;
  const data = new Float32Array(width * height), raw = new Uint32Array(data.buffer);
  const indices = new Uint8Array(cells);
  const slots = new Uint8Array(stripes * SLOTS), counts = new Uint16Array(stripes);
  let p = 0;
  for (let i = 0; i < runs.length; i++) {
    const token = runs[i];
    if (token >= EMPTY_RUN) {
      p += token - EMPTY_RUN + 1;
      continue;
    }
    const pair = token & (SLOTS - 1), end = p + (token >>> 10) + 1;
    if (end > cells) return;
    do {
      const x = p % columns;
      const stripe = x >> pairStripeShift;
      const address = stripe * SLOTS + pair;
      let slot = slots[address];
      if (!slot) {
        if (!(coverage[pair] | materials[pair])) return;
        slot = ++counts[stripe];
        if (slot >= width) return;
        slots[address] = slot;
        const at = stripe * 2 * width + slot;
        raw[at] = coverage[pair];
        data[at + width] = materials[pair];
      }
      // Runs can cross both a stripe boundary and the short last stripe
      // at the end of a Nightmare or NG+ row.
      const stop = Math.min(end, p + columns - x, p + stripeWidth - (x & (stripeWidth - 1)));
      while (p < stop) indices[p++] = slot;
    } while (p < end);
  }
  if (p === cells) return { width, height, data, indices };
}

/** Decode directly into the upload texture, checking each referenced pair. An
 * empty range maps to slot zero. The first float row preserves coverage
 * bits and the second holds integer IDs, all exactly representable in f32. */
export function materialPairTexture(packet: Runs, cells: number, columns?: number) {
  if (!validRuns(packet, cells)) return;
  if (columns !== undefined && Number.isInteger(columns) && columns > 0 && columns <= MAX_COLUMNS && cells % columns === 0) {
    const compact = stripeTexture(packet, cells, columns);
    if (compact) return compact;
  }
  const { runs, coverage, materials } = packet;
  const width = pairTextureWidth, data = new Float32Array(width * 2);
  new Uint32Array(data.buffer).set(coverage, 1);
  data.set(materials, width + 1);
  const indices = new Uint16Array(cells);
  let p = 0;
  for (let i = 0; i < runs.length; i++) {
    const token = runs[i];
    if (token >= EMPTY_RUN) {
      p += token - EMPTY_RUN + 1;
      continue;
    }
    const slot = (token & (SLOTS - 1)) + 1, end = p + (token >>> 10) + 1;
    if (end > cells || !(coverage[slot - 1] | materials[slot - 1])) return;
    while (p < end) indices[p++] = slot;
  }
  if (p === cells) return { width, height: 2, data, indices };
}

export type MaterialPairs = NonNullable<ReturnType<typeof materialPairTexture>>;

/** The shader and native scene edges sample the same two adjacent rows.
 * Supply a wrapped world column, including the short final stripe of NG+. */
export function pairOffset(pairs: MaterialPairs, column: number, index: number) {
  return pairs.indices[index] +
    (pairs.indices instanceof Uint8Array ? (column >> pairStripeShift) * 2 * pairs.width : 0);
}

/** Atlas padding and unused liquid/plant table rows contain long zero spans.
 * Each header gives the number of skipped words and following literal words,
 * both unsigned 16-bit counts. Read floats as bits, including signed zero. */
export function encodeTextureWords(input: Uint8Array | Float32Array) {
  if (input.byteOffset % 4 || input.byteLength % 4 || input.byteLength > MAX_TEXTURE_WORDS * 4) return;
  const source = new Uint32Array(input.buffer, input.byteOffset, input.byteLength / 4);
  const data = new Uint32Array(Math.floor(source.length * 0.75));
  let at = 0;
  for (let i = 0; i < source.length;) {
    if (at === data.length) return;
    const packet = at++, start = i;
    let end = Math.min(source.length, i + 65535);
    while (i < end && !source[i]) i++;
    const blank = i - start;
    end = Math.min(source.length, i + 65535, i + data.length - at);
    while (i < end && source[i]) data[at++] = source[i++];
    data[packet] = (blank << 16) | (at - packet - 1);
  }
  return data.slice(0, at);
}

export function decodeTextureWords(data: Uint32Array, words: number) {
  if (!(data instanceof Uint32Array) || !Number.isInteger(words) || words < 1 ||
      words > MAX_TEXTURE_WORDS || !data.length || data.length > words * 0.75) return;
  const result = new Uint32Array(words);
  let to = 0;
  for (let i = 0; i < data.length;) {
    const head = data[i++];
    to += head >>> 16;
    const end = i + (head & 65535);
    if (!head || end > data.length || to + end - i > words) return;
    while (i < end) result[to++] = data[i++];
  }
  if (to === words) return result;
}
