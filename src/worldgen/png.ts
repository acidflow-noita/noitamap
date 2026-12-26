import { getFromZipFirst, preparedTemplate, preparedWang } from '../telescope/template-inputs';

function original(url: string) {
  // Only local archives and the existing allowlisted packaged PNGs can supply
  // image bytes. Resolve the lazy decoder while those bytes are being read.
  return Promise.all([getFromZipFirst(url), import('./png-reader')]);
}

/** Placement data must retain RGB even under alpha zero. The prepared
 * images have no bitmap, so bitmap requests use the original archive. */
export async function loadPNG(url: string, { bitmap = true }: { bitmap?: boolean } = {}) {
  if (!bitmap) {
    const ready = preparedTemplate(url) ?? await preparedWang(url);
    if (ready) return ready;
  }
  const [source, reader] = await original(url);
  return reader.decode(source, bitmap);
}

export async function sanitizePng(url: string) {
  const [source, reader] = await original(url);
  return reader.sanitize(source);
}

export async function loadPNGBitmap(url: string) {
  return typeof createImageBitmap === 'function' ? createImageBitmap(await sanitizePng(url)) : null;
}
