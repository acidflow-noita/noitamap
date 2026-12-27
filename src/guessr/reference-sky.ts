import { painterFromArchive } from '../sky/art';
import { SkyMatte } from '../sky/matte';
import { loadSkyDirectory, skyStripReader } from '../sky/matte-strips';
import type { StartingSky } from '../sky/start-state';
import skyStrips from 'virtual:noitamap-sky-strips';
import opening from './reference-opening.json';
import { referencePainter } from './reference-pixels';

async function unpack(url: string | URL) {
  const response = await fetch(url, { signal: AbortSignal.timeout(4000) });
  if (!response.ok || !response.body) throw Error('Reference sky unavailable');
  return new Response(response.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

// Fetch only the visible strips of the same regular sky mask as the map.
// The complete files remain a fallback for builds without compact assets.
export async function referenceSky(art: Response) {
  const strips = skyStrips.regular;
  const [coarse, paint] = await Promise.all([
    loadSkyDirectory(strips, unpack, () => unpack(new URL('../sky/regular-matte.bin', import.meta.url))),
    painterFromArchive(art, opening as StartingSky),
  ]);
  const matte = new SkyMatte(coarse,
    () => unpack(new URL('../sky/regular-matte-fine.bin', import.meta.url)),
    skyStripReader(coarse, strips, unpack));
  return referencePainter(matte, paint);
}
