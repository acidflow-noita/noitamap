export type MarkerSheet = HTMLImageElement | ImageBitmap;

// Ask the browser to keep the lossless color bytes on decode. Chromium's
// WebP decoder rounds translucent pixels differently when premultiplying
// internally. Convert after decode, once, for Canvas and WebGL alike.
export async function decodePackedSheet(file: Blob) {
  const rgba = await createImageBitmap(file, { premultiplyAlpha: 'none' });
  try { return await createImageBitmap(rgba, { premultiplyAlpha: 'premultiply' }); }
  finally { rgba.close(); }
}

type Sheet = { png: Blob; decode?: Promise<ImageBitmap>; image?: ImageBitmap };
const sheets = new WeakMap<MarkerSheet, Sheet>();

/** Retain only the immutable marker PNG after its object URL is revoked. */
export function rememberMarkerSheet(image: HTMLImageElement, png: Blob) {
  sheets.set(image, { png });
}

export function markerSheetSource(image: MarkerSheet) {
  return sheets.get(image)?.image ?? image;
}

/** If a live overview is about to need markers, decode the same immutable
 * sheet while the layout worker is busy. A failed hint leaves the ordinary
 * loaded-image fallback available. */
export async function decodeMarkerSheet(image: MarkerSheet) {
  if ('close' in image) return image;
  const sheet = sheets.get(image);
  if (!sheet || sheet.image) return sheet?.image;
  return sheet.image = await (sheet.decode ??= createImageBitmap(sheet.png));
}

/** Creating a bitmap from a large HTML image can synchronously decode
 * its PNG again. Decode the Blob asynchronously once and give each worker
 * an independent handle so transferring it leaves live drawing intact. */
export async function copyMarkerSheet(image: MarkerSheet) {
  const sheet = sheets.get(image);
  if (sheet) {
    try {
      return await createImageBitmap((await decodeMarkerSheet(image))!);
    } catch { /* A loaded HTML image may still work if Blob decoding is unavailable. */ }
  }
  return createImageBitmap(image);
}
