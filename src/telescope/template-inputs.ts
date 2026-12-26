import templates, { packedTemplates, wangPage } from 'virtual:noitamap-telescope-templates';
import { AssetCatalog } from '../data-archive';
import { telescopePathToZipPath } from './telescope-asset-paths';
import { getFromZipFirst as readOriginal } from './zip-extraction-shim';
import { maxWangPageBytes, sharedWangPage, type WangPage } from './wang-page';

let catalog: AssetCatalog | undefined;

/** Give each consumer its own pixels. Generating a new world may adjust
 * individual biome colors, so the shared representation stays immutable. */
export function preparedTemplate(url: string) {
  const packed = packedTemplates[telescopePathToZipPath(url)];
  if (!packed) return;
  const [width, height, size, encoded] = packed;
  const count = Math.abs(size);
  const decode = (source: string) => {
    const data = atob(source), bytes = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) bytes[i] = data.charCodeAt(i);
    return bytes;
  };
  const bytes = decode(encoded);
  let runs = bytes;
  if (size < 0) {
    const base = packedTemplates['data/biome_impl/biome_map.png'];
    if (!base || base[0] !== width || base[1] !== height || base[2] !== count || (bytes.length - count * 4) % 8) {
      throw Error('Invalid shared biome palette: ' + url);
    }
    runs = decode(base[3]);
  }
  const colors = new Uint32Array(bytes.buffer, 0, count);
  const pixels = new Uint32Array(width * height);
  let offset = 0;
  for (let i = count * 4; i < runs.length; i += 2) {
    const end = offset + runs[i] + 1, slot = runs[i + 1];
    if (!(slot < count && end <= pixels.length)) throw Error('Invalid template run: ' + url);
    pixels.fill(colors[slot], offset, end);
    offset = end;
  }
  if (offset !== pixels.length) throw Error('Truncated template: ' + url);
  if (size < 0) {
    const changes = new Uint32Array(bytes.buffer, count * 4);
    const offsets = new DataView(bytes.buffer, count * 4);
    for (let i = 0; i < changes.length; i += 2) {
      const at = offsets.getUint32(i * 4, true);
      if (at >= pixels.length) throw Error('Invalid biome palette correction: ' + url);
      pixels[at] = changes[i + 1];
    }
  }
  return { data: new Uint8Array(pixels.buffer), width, height, bitmap: null };
}

/** A worker loading a palette or Wang template need not read the entire game
 * catalog. Unlisted PNGs retain the exact scene/alias/archive fallback chain. */
export function getFromZipFirst(url: string): Promise<Blob> {
  catalog ??= new AssetCatalog(templates);
  const file = catalog.file(telescopePathToZipPath(url));
  return file ? file.async('blob') : readOriginal(url);
}

let unavailable = false;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

async function inflateWang(index: WangPage) {
  const size = index.bytes;
  if (index.version !== 2 || index.pages.length !== 1 ||
      !Number.isSafeInteger(size) || size < 1 || size > maxWangPageBytes) throw Error('Invalid Wang page');
  const source = new AssetCatalog({ version: 1, pages: index.pages, entries: { wang: [0, 0, index.pages[0].bytes] } });
  const compressed = await source.file('wang')!.async('blob');
  const reader = compressed.stream().pipeThrough(new DecompressionStream('gzip')).getReader();
  const bytes = new Uint8Array(size);
  let at = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.length > size - at) {
      await reader.cancel();
      throw Error('Unexpected Wang page size');
    }
    bytes.set(value, at);
    at += value.length;
  }
  if (at !== size) throw Error('Incomplete Wang page');
  return bytes.buffer;
}

// A single source page supplies the layout batch. Each decoded image owns
// independent pixels, leaving the intermediate runs free to be collected.
export async function preparedWang(url: string) {
  if (!wangPage || unavailable || !littleEndian || typeof DecompressionStream !== 'function') return;
  const index = wangPage, name = telescopePathToZipPath(url);
  if (!index.entries || !Object.hasOwn(index.entries, name)) return;
  try {
    const [offset, length, pixelsExpected] = index.entries[name];
    if (!Number.isSafeInteger(offset) || offset < 0 || offset % 4 || !Number.isSafeInteger(length) ||
        length < 8 || offset + length > index.bytes) throw Error('Invalid Wang range');
    const bytes = await sharedWangPage(() => inflateWang(index));
    const [width, height, colors, reserved] = new Uint16Array(bytes, offset, 4);
    if (!width || !height || width > 4096 || height > 4096 || !colors || reserved) throw Error('Invalid palette');
    const size = width * height, start = 8 + colors * 4, wide = colors > 256, step = wide ? 3 : 2;
    if (size !== pixelsExpected || length <= start || (length - start) % step || (length - start) / step * 256 < size)
      throw Error('Invalid Wang runs');
    const palette = new Uint32Array(bytes, offset + 8, colors);
    const runs = new Uint8Array(bytes, offset + start, length - start);
    const pixels = new Uint32Array(size);
    let at = 0;
    for (let i = 0; i < runs.length;) {
      const count = runs[i++] + 1;
      let slot = runs[i++];
      if (wide) slot |= runs[i++] << 8;
      const end = at + count;
      if (slot >= colors || end > size) throw Error('Invalid Wang run');
      const color = palette[slot];
      if (count >= 24) { pixels.fill(color, at, end); at = end; }
      else while (at < end) pixels[at++] = color;
    }
    if (at !== size) throw Error('Incomplete Wang image');
    return { width, height, data: new Uint8Array(pixels.buffer), bitmap: null };
  } catch (error) {
    // A missing, damaged or unsupported page must still use the original
    // validated PNGs. Already running misses share the same fallback.
    if (!unavailable) console.warn('[Telescope] Using original Wang PNGs:', error);
    unavailable = true;
  }
}
