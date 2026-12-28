import { createHash } from 'node:crypto';
import { decode } from 'fast-png';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';

export type MarkerAtlas = Record<string, { x: number; y: number; w: number; h: number }>;
/** Put the small rectangle deltas together for HTTP compression. Keep the
 * full metadata for every alias, sharing only identical animation lists. */
export function packMarkerAtlas(atlas: MarkerAtlas) {
  const dx: number[] = [], dy: number[] = [], widths: number[] = [], heights: number[] = [];
  const extras = [], animations = [], seen = new Map<string, number>();
  let lastX = 0, lastY = 0;
  for (const { x, y, w, h, ...rest } of Object.values(atlas)) {
    dx.push(x - lastX);
    dy.push(y - lastY);
    lastX = x;
    lastY = y;
    widths.push(w);
    heights.push(h);
    const extra: Record<string, unknown> = rest;
    if (Array.isArray(extra.anims)) {
      const key = JSON.stringify(extra.anims);
      if (!seen.has(key)) seen.set(key, animations.push(extra.anims) - 1);
      extra.anims = seen.get(key);
    }
    extras.push(Object.keys(extra).length ? extra : null);
  }
  return [Object.keys(atlas), dx, dy, widths, heights, extras, animations];
}

type Frame = { x: number; y: number; w: number; h: number; data: Buffer };

/** Transparent gaps and repeated sprites favor unfiltered bytes, while
 * vertically repeated rows benefit from PNG's Up filter. Compare short
 * bands so a switch cannot destroy compression in every adjacent row. */
function markerPng(width: number, height: number, pixels: Uint8Array): Buffer {
  const stride = 1 + width * 4, rows = Buffer.allocUnsafe(height * stride);
  const scratch = Buffer.allocUnsafe(16 * stride);
  for (let y = 0; y < height; y += 16) {
    const end = Math.min(y + 16, height);
    const plain = rows.subarray(y * stride, end * stride);
    const up = scratch.subarray(0, plain.length);
    for (let row = y; row < end; row++) {
      const at = (row - y) * stride, src = row * (stride - 1);
      plain[at] = 0;
      up[at] = 2;
      for (let x = 0; x < stride - 1; x++) {
        const value = pixels[src + x];
        plain[at + x + 1] = value;
        up[at + x + 1] = value - (row ? pixels[src + x - stride + 1] : 0);
      }
    }
    if (deflateRawSync(up, { level: 5 }).length < deflateRawSync(plain, { level: 5 }).length)
      plain.set(up);
  }
  // Non-interlaced 8-bit RGBA, identical to the original fast-png output.
  function chunk(type: string, data: Buffer) {
    const part = Buffer.allocUnsafe(data.length + 12);
    part.writeUInt32BE(data.length);
    part.write(type, 4, 4, 'ascii');
    part.set(data, 8);
    part.writeUInt32BE(crc32(part.subarray(4, 8 + data.length)), 8 + data.length);
    return part;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 6], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9, memLevel: 7 })), chunk('IEND', Buffer.alloc(0))]);
}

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
  // The complete creature frames need wider rows to stay below 2048px tall.
  const width = 1984;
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
  const sheet = markerPng(width, height, pixels);
  if (sheet.length >= png.length) return;
  const placed = Object.fromEntries(entries.map(([key, { x, y }]) => [key, { ...atlas[key], x, y }]));
  return { sheet, atlas: placed };
}
