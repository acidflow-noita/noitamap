import { readMapAsset } from '../asset-transfer';
import { reduceRgba2 } from './rgba-reduction.js';
import coverage from './legacy-creatures/spells/coverage.json';

// Only the overview (levels 11–12) lives in the regular repair file.
// The detail records share one dictionary of the 16×16 visible card faces.
const urls = import.meta.glob<string>('./legacy-creatures/spells/*.bin', { eager: true, query: '?url', import: 'default' });
type Paint = (x: number, y: number, before: number, after: number) => void;
type Edge = (actual: number, expected: number) => boolean;
type Block = { x: number; y: number; data: Uint32Array };

// Same straight-alpha rounding as the native decoration pass.
function composite(ink: number, base: number) {
  const alpha = ink >>> 24;
  if (!alpha) return base;
  if (alpha === 255 || !(base >>> 24)) return ink;
  const weight = (base >>> 24) * (255 - alpha), total = alpha * 255 + weight;
  let result = Math.round(total / 255) << 24;
  for (let i = 0; i < 24; i += 8)
    result |= Math.round((((ink >>> i) & 255) * alpha * 255 + ((base >>> i) & 255) * weight) / total) << i;
  return result >>> 0;
}

/** Replay only the branches touching a card. Unchanged quadrants supply a
 * single, already-reduced sibling colour at exactly the required resolution.
 * The two reserved words are impossible colours (zero alpha, nonzero RGB). */
function blockReader(faces: Uint32Array) {
  const old = new Uint32Array(64 * 64), next = new Uint32Array(64 * 64);
  const levels = () => Array.from({ length: 6 }, () => new Uint32Array(4));
  const before = levels(), after = levels();
  const bytes = (level: Uint32Array) => new Uint8Array(level.buffer);
  const a = before.map(bytes), b = after.map(bytes);
  const reduced = new Uint32Array(1), target = bytes(reduced);
  return (block: Block, depth: number, paint: Paint) => {
    const { data } = block;
    old.fill(0);
    next.fill(0);
    let p = 3;
    for (let n = 0; n < data[2]; n++) {
      const command = data[p++], face = ((command >>> 16) & 0x7fff) * 256;
      const x = (command & 255) - 16, y = ((command >>> 8) & 255) - 16;
      if (face + 256 > faces.length) throw Error('Missing archived spell face');
      const layer = command >>> 31 ? next : old;
      for (let v = Math.max(0, -y); v < Math.min(16, 64 - y); v++)
        for (let u = Math.max(0, -x); u < Math.min(16, 64 - x); u++) {
          const pixel = faces[face + 16 * v + u];
          if (pixel) layer[(y + v) * 64 + x + u] = pixel;
        }
    }
    function visit(d: number, x: number, y: number, slot: number) {
      const word = data[p++];
      let from = word, to = word;
      if (word === 1) {
        if (!d) throw Error('Invalid spell quadrant');
        const half = 1 << (d - 1);
        visit(d - 1, x, y, 0);
        visit(d - 1, x + half, y, 1);
        visit(d - 1, x, y + half, 2);
        visit(d - 1, x + half, y + half, 3);
        if (d > depth) return;
        // The baker leaves an all-transparent destination untouched.
        reduced[0] = 0;
        reduceRgba2(a[d - 1], 2, 2, target);
        from = reduced[0];
        reduced[0] = 0;
        reduceRgba2(b[d - 1], 2, 2, target);
        to = reduced[0];
      } else if (word === 2) {
        // Another marker intersects the card. Preserve its original draw order.
        from = data[p++];
        to = data[p++];
      } else if (!d) {
        from = composite(old[y * 64 + x], word);
        to = composite(next[y * 64 + x], word);
      }
      if (d < depth) {
        before[d][slot] = from;
        after[d][slot] = to;
      } else if (d === depth && from !== to) {
        paint((block.x + x) >> d, (block.y + y) >> d, from >>> 24 ? from : 0, to >>> 24 ? to : 0);
      }
    }
    visit(6, 0, 0, 0);
    if (p !== data.length) throw Error('Invalid spell record length');
  };
}

export function decodeSpellTiles(words: Uint32Array, faces: Uint32Array) {
  const blocks: Block[] = [];
  for (let p = 0; p < words.length;) {
    const xy = words[p], length = words[p + 1];
    if (!(length >= 4) || p + length > words.length || words[p + 2] >= length - 3)
      throw Error('Invalid archived spell block');
    blocks.push({ x: (xy & 65535) * 64, y: (xy >>> 16) * 64, data: words.subarray(p, p + length) });
    p += length;
  }
  const read = blockReader(faces);
  return (depth: number, left: number, top: number, right: number, bottom: number, paint: Paint) => {
    for (const block of blocks) {
      if (block.x + 64 <= left << depth || block.x >= right << depth ||
          block.y + 64 <= top << depth || block.y >= bottom << depth) continue;
      read(block, depth, paint);
    }
  };
}

const files = new Map<string, Promise<Uint32Array>>();
function load(file: string) {
  let pending = files.get(file);
  if (!pending) {
    const url = urls['./legacy-creatures/spells/' + file + '.bin'];
    pending = readMapAsset(signal => fetch(url, { signal, cache: 'force-cache' }), async response => {
      if (!response.ok || !response.body) throw Error('Missing archived spell data');
      const raw = response.body.pipeThrough(new DecompressionStream('gzip'));
      return new Uint32Array(await new Response(raw).arrayBuffer());
    });
    files.set(file, pending);
    pending.catch(() => files.delete(file));
  }
  return pending;
}

// One bit per native 512×512 tile. Do not fetch either plane while looking
// at the main map. Both neighbours need the two-pixel DZI overlap.
function plane(file: string) {
  const entry = coverage[file as keyof typeof coverage];
  if (!entry) return;
  const x = Number(entry[0]), y = Number(entry[1]), bits = atob(String(entry[2]));
  let pending: Promise<ReturnType<typeof decodeSpellTiles>> | undefined;
  return {
    intersects(left: number, top: number, right: number, bottom: number) {
      for (let j = Math.max(top - y, 0); j <= bottom - y && j * 2 < bits.length; j++) {
        const row = bits.charCodeAt(j * 2) | (bits.charCodeAt(j * 2 + 1) << 8);
        for (let i = Math.max(left - x, 0); i <= right - x && i < 16; i++)
          if (row & (1 << i)) return true;
      }
      return false;
    },
    read() {
      return pending ??= Promise.all([load(file), load('cards')])
        .then(([data, faces]) => decodeSpellTiles(data, faces))
        .catch(error => { pending = undefined; throw error; });
    },
  };
}

/** Called only after matching an archived render ID, world extent and
 * full tile-index digest. Detail data is read on the first affected tile. */
export function archivedSpellTiles(id: string, sameEdge: Edge) {
  const sky = plane(id + '-sky'), hell = plane(id + '-hell');
  function select(level: number, x: number, y: number) {
    if (level < 13 || level > 17) return;
    const scale = 1 << (17 - level);
    const hit = (p: typeof sky) => p?.intersects(x * scale - 1, y * scale - 1, (x + 1) * scale, (y + 1) * scale);
    return hit(sky) ? sky : hit(hell) ? hell : undefined;
  }
  return {
    affected: (level: number, x: number, y: number) => !!select(level, x, y),
    async apply(level: number, x: number, y: number, ctx: CanvasRenderingContext2D) {
      const part = select(level, x, y);
      if (!part) return;
      const read = await part.read();
      const left = Math.max(0, x * 512 - 2), top = Math.max(0, y * 512 - 2);
      const { width, height } = ctx.canvas;
      const image = ctx.getImageData(0, 0, width, height);
      const pixels = new Uint32Array(image.data.buffer, image.data.byteOffset, width * height);
      let changed = false;
      read(17 - level, left, top, left + width, top + height, (u, v, before, after) => {
        if (u < left || v < top || u >= left + width || v >= top + height) return;
        const index = (v - top) * width + u - left, pixel = pixels[index];
        if (pixel !== after && (pixel === before || sameEdge(pixel, before))) {
          pixels[index] = after;
          changed = true;
        }
      });
      if (changed) ctx.putImageData(image, 0, 0);
    },
  };
}
