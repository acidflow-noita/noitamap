import templates, { packedTemplates, wangPage } from 'virtual:noitamap-telescope-templates';
import { AssetCatalog } from '../data-archive';
import { telescopePathToZipPath } from './telescope-asset-paths';
import { getFromZipFirst as readOriginal } from './zip-extraction-shim';

let catalog: AssetCatalog | undefined;

/** Give each consumer its own pixels. Generating a new world may adjust
 * individual biome colors, so the shared representation stays immutable. */
export function preparedTemplate(url: string) {
  const packed = packedTemplates[telescopePathToZipPath(url)];
  if (!packed) return;
  const [width, height, count, encoded] = packed;
  const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  const colors = new Uint32Array(bytes.buffer, 0, count);
  const pixels = new Uint32Array(width * height);
  let offset = 0;
  for (let i = count * 4; i < bytes.length; i += 2) {
    const end = offset + bytes[i] + 1, slot = bytes[i + 1];
    if (!(slot < count && end <= pixels.length)) throw Error('Invalid template run: ' + url);
    pixels.fill(colors[slot], offset, end);
    offset = end;
  }
  if (offset !== pixels.length) throw Error('Truncated template: ' + url);
  return { data: new Uint8Array(pixels.buffer), width, height, bitmap: null };
}

/** A worker loading a palette or Wang template need not read the entire game
 * catalog. Unlisted PNGs retain the exact scene/alias/archive fallback chain. */
export function getFromZipFirst(url: string): Promise<Blob> {
  catalog ??= new AssetCatalog(templates);
  const file = catalog.file(telescopePathToZipPath(url));
  return file ? file.async('blob') : readOriginal(url);
}

let packedCatalog: AssetCatalog | undefined, unavailable = false;
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
// Only the layout worker expands these templates. It retains its usual
// independent image buffers and releases each temporary palette on return.
export async function preparedWang(url: string) {
  if (!wangPage || unavailable || !littleEndian || typeof DecompressionStream !== 'function') return;
  packedCatalog ??= new AssetCatalog(wangPage);
  const file = packedCatalog.file(telescopePathToZipPath(url));
  if (!file) return;
  try {
    const compressed = await file.async('blob');
    const bytes = await new Response(compressed.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    const [width, height, colors, reserved] = new Uint16Array(bytes, 0, 4);
    if (!width || !height || width > 4096 || height > 4096 || !colors || reserved) throw Error('Invalid palette');
    const size = width * height, start = 8 + colors * 4;
    if (bytes.byteLength !== start + size * (colors > 256 ? 2 : 1)) throw Error('Invalid dimensions');
    const palette = new Uint32Array(bytes, 8, colors);
    const indices = colors > 256 ? new Uint16Array(bytes, start) : new Uint8Array(bytes, start);
    const pixels = new Uint32Array(size);
    for (let i = 0; i < size; i++) {
      const slot = indices[i];
      if (slot >= colors) throw Error('Invalid palette index');
      pixels[i] = palette[slot];
    }
    return { width, height, data: new Uint8Array(pixels.buffer), bitmap: null };
  } catch (error) {
    // A missing, damaged or unsupported page must still use the original
    // validated PNGs. Already running misses share the same fallback.
    if (!unavailable) console.warn('[Telescope] Using original Wang PNGs:', error);
    unavailable = true;
  }
}
