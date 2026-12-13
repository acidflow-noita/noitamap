import templates, { packedTemplates } from 'virtual:noitamap-telescope-templates';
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
