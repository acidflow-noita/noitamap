import { createHash } from 'node:crypto';
import { decode, encode } from 'fast-png';

export type MarkerAtlas = Record<string, { x: number; y: number; w: number; h: number }>;
type Frame = { x: number; y: number; w: number; h: number; data: Buffer };

/** The source sheet also contains obsolete rectangles shadowed by later
 * aliases. Repack only the final atlas and keep the canonical PNG and JSON
 * available to older clients. Never combine two keys' animation metadata. */
export function packMarkerSheet(png: Buffer, atlas: MarkerAtlas) {
  const image = decode(png);
  if (image.channels !== 4 || image.depth !== 8) throw Error('Expected an RGBA sprite sheet');
  const frames = new Map<string, Frame>();
  const positions = new Map<string, Frame>();
  const entries: [string, Frame][] = [];
  for (const [key, { x, y, w, h }] of Object.entries(atlas)) {
    if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w < 1 || h < 1 ||
        x + w > image.width || y + h > image.height) throw Error('Invalid marker rectangle for ' + key);
    const position = [x, y, w, h].join('/');
    let frame = positions.get(position);
    if (!frame) {
      const data = Buffer.allocUnsafe(w * h * 4);
      for (let row = 0; row < h; row++) {
        const start = ((y + row) * image.width + x) * 4;
        data.set(image.data.subarray(start, start + w * 4), row * w * 4);
      }
      const fingerprint = w + '/' + h + '/' + createHash('sha256').update(data).digest('hex');
      frame = frames.get(fingerprint);
      if (frame && !frame.data.equals(data)) throw Error('Mismatched marker bytes for ' + key);
      if (!frame) {
        frame = { x: 0, y: 0, w, h, data };
        frames.set(fingerprint, frame);
      }
      positions.set(position, frame);
    }
    entries.push([key, frame]);
  }

  // Shorter rows put vertical repeats within deflate's window. Leave a
  // transparent texel between neighbours and keep both axes within 2048.
  const width = 1280;
  let left = 0, top = 0, height = 0;
  for (const frame of [...frames.values()].sort((a, b) => b.h - a.h)) {
    if (frame.w > width) return;
    if (left + frame.w > width) { top = height + 1; left = 0; }
    frame.x = left;
    frame.y = top;
    left += frame.w + 1;
    height = Math.max(height, top + frame.h);
  }
  if (!height || height > 2048 || width * height >= image.width * image.height) return;
  const pixels = new Uint8Array(width * height * 4);
  for (const { x, y, w, h, data } of frames.values()) {
    for (let row = 0; row < h; row++)
      pixels.set(data.subarray(row * w * 4, (row + 1) * w * 4), ((row + y) * width + x) * 4);
  }
  const sheet = Buffer.from(encode({ width, height, data: pixels, channels: 4, depth: 8 }, { zlib: { level: 9 } }));
  if (sheet.length >= png.length) return;
  const placed = Object.fromEntries(entries.map(([key, { x, y }]) => [key, { ...atlas[key], x, y }]));
  return { sheet, atlas: placed };
}
