import templates from 'virtual:noitamap-telescope-templates';
import { AssetCatalog } from '../data-archive';
import { telescopePathToZipPath } from './telescope-asset-paths';
import { getFromZipFirst as readOriginal } from './zip-extraction-shim';

let catalog: AssetCatalog | undefined;

/** A worker loading a palette or Wang template need not read the entire game
 * catalog. Unlisted PNGs retain the exact scene/alias/archive fallback chain. */
export function getFromZipFirst(url: string): Promise<Blob> {
  catalog ??= new AssetCatalog(templates);
  const file = catalog.file(telescopePathToZipPath(url));
  return file ? file.async('blob') : readOriginal(url);
}
