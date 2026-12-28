import type { AtlasEntry } from './marker-projection';

type PackedAtlas = [
  string[], number[], number[], number[], number[],
  ({ anims?: number } | null)[], Record<string, unknown>[][],
];

/** Development and the split-script fallback still use the canonical map.
 * Give each sprite its own animation objects, as in that original JSON. */
export function unpackMarkerAtlas(data: Record<string, AtlasEntry> | PackedAtlas): Record<string, AtlasEntry> {
  if (!Array.isArray(data)) return data;
  const [keys, dx, dy, widths, heights, extras, animations] = data;
  if (![dx, dy, widths, heights, extras].every(column => column.length === keys.length))
    throw Error('Incomplete marker atlas');
  const atlas: Record<string, AtlasEntry> = Object.create(null);
  let x = 0, y = 0;
  for (let i = 0; i < keys.length; i++) {
    x += dx[i];
    y += dy[i];
    const extra = extras[i];
    const entry = { x, y, w: widths[i], h: heights[i], ...extra };
    if (extra?.anims !== undefined)
      Object.assign(entry, { anims: animations[extra.anims].map(frame => ({ ...frame })) });
    atlas[keys[i]] = entry;
  }
  return atlas;
}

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
