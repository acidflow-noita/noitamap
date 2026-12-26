import { fullPixelDataAssets, fullPixelDataName } from '../telescope/full-pixel-data';
import { downloadTerrainTexture } from '../telescope/texture-download';
import { readTelescopeAsset } from '../telescope/telescope-assets';
import { immutableTelescopeAssets, revisionedAssetUrl } from '../telescope/immutable-assets';
import { provenance } from 'virtual:noitamap-telescope-asset-identity';

/** A scoped reader for the renderer. Only the build's known asset URLs ever
 * reach fetch. Scene art and template paths are resolved inside the archive. */
export async function fetchWorldAsset(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') throw new TypeError('Read-only world asset');
  init.signal?.throwIfAborted();
  const relative = /^(?:\.\.?\/)?data\/([A-Za-z0-9_./-]+)$/.exec(path)?.[1];
  if (!relative || relative.split('/').some(part => !part || part === '..' || part === '.'))
    throw new TypeError('Invalid world asset path');
  const name = fullPixelDataName(path);
  if (name) {
    const asset = revisionedAssetUrl(fullPixelDataAssets[name], provenance);
    if (method === 'HEAD') return fetch(asset, { cache: 'force-cache', ...init });
    return immutableTelescopeAssets.fetch(`full-pixel/${name}`, provenance,
      (transfer, monitor, canRetry) => {
        const read = async (url: string) =>
          monitor(await fetch(url, { cache: 'force-cache', ...init, signal: transfer }));
        return downloadTerrainTexture(name, asset, read, undefined, canRetry);
      }, init.signal);
  }
  const blob = await readTelescopeAsset(path);
  init.signal?.throwIfAborted();
  if (!blob) return new Response(null, { status: 404 });
  return new Response(method === 'HEAD' ? null : blob, {
    headers: { 'Content-Type': blob.type, 'Content-Length': String(blob.size) },
  });
}

export function prefetchMaterialAtlas() {
  return Promise.all([fetchWorldAsset('../data/material_atlas.bin'), fetchWorldAsset('../data/material_atlas.json')]);
}
