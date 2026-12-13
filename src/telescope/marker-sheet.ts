type Sheet = { png: Blob; decode?: Promise<ImageBitmap>; image?: ImageBitmap };
const sheets = new WeakMap<HTMLImageElement, Sheet>();

/** Retain only the immutable marker PNG after its object URL is revoked. */
export function rememberMarkerSheet(image: HTMLImageElement, png: Blob) {
  sheets.set(image, { png });
}

export function markerSheetSource(image: HTMLImageElement) {
  return sheets.get(image)?.image ?? image;
}

/** Creating a bitmap from a large HTML image can synchronously decode
 * its PNG again. Decode the Blob asynchronously once and give each worker
 * an independent handle so transferring it leaves live drawing intact. */
export async function copyMarkerSheet(image: HTMLImageElement) {
  const sheet = sheets.get(image);
  if (sheet) {
    try {
      sheet.image = await (sheet.decode ??= createImageBitmap(sheet.png));
      return await createImageBitmap(sheet.image);
    } catch { /* A loaded HTML image may still work if Blob decoding is unavailable. */ }
  }
  return createImageBitmap(image);
}
