import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import type { buildRuntimeAssets, RuntimeAssetIndex } from './runtime-assets.ts';

type Assets = Awaited<ReturnType<typeof buildRuntimeAssets>>;
type Inputs = Assets & { wang?: { index: RuntimeAssetIndex; replaced: Set<string> } };

/** One gzip stream per image. Fully preserve the authored RGB under transparent
 * pixels and use 16-bit indices for the Mines' larger palette. This is the
 * same PNG decoder as the browser fallback, before any canvas conversion. */
function encode(bytes: Buffer) {
  const png = createRequire(import.meta.url)('upng-js');
  const image = png.decode(Uint8Array.from(bytes).buffer);
  const { width, height } = image;
  const pixels = new Uint32Array(png.toRGBA8(image)[0]);
  if (!width || !height || width > 4096 || height > 4096 || pixels.length !== width * height) return;
  const palette = new Map<number, number>();
  for (const color of pixels) if (!palette.has(color)) palette.set(color, palette.size);
  if (palette.size > 65535) return;
  const step = palette.size > 256 ? 2 : 1;
  const start = 8 + 4 * palette.size;
  const result = Buffer.alloc(start + pixels.length * step);
  result.writeUInt16LE(width);
  result.writeUInt16LE(height, 2);
  result.writeUInt16LE(palette.size, 4);
  // Store literal RGBA bytes, independent of the build machine's endian order.
  const rgba = new Uint8Array(pixels.buffer);
  for (let i = 0; i < pixels.length; i++) {
    const index = palette.get(pixels[i])!;
    const p = 8 + index * 4, src = i * 4;
    result[p] = rgba[src]; result[p + 1] = rgba[src + 1];
    result[p + 2] = rgba[src + 2]; result[p + 3] = rgba[src + 3];
    result[start + i * step] = index;
    if (step === 2) result[start + i * step + 1] = index >> 8;
  }
  return gzipSync(result, { level: 9 });
}

/** Preserve both original archives. The idle downloader can skip a source
 * page only when every file in it has a compact equivalent. */
export function addWangPage(source: Assets): Inputs {
  const { assets, manifests } = source;
  const parts: Buffer[] = [];
  const entries: RuntimeAssetIndex['entries'] = {};
  const replaced = new Set<string>(), keep = new Set<string>();
  let length = 0;
  for (const group of ['main', 'wang_tiles']) {
    const index: RuntimeAssetIndex = JSON.parse(assets.get(manifests[group].file)!.toString());
    for (const [file, [id, offset, size]] of Object.entries(index.entries)) {
      const name = group === 'main' ? file : 'data/wang_tiles/' + file;
      const page = index.pages[id].file;
      if (!name.startsWith('data/wang_tiles/') || !name.endsWith('.png') || /\/winter_caves(?:_2)?\.png$/.test(name)) {
        keep.add(page);
        continue;
      }
      if (entries[name]) continue; // Same main-first ordering as telescopeTemplateIndex.
      const encoded = encode(assets.get(page)!.subarray(offset, offset + size));
      if (!encoded) { keep.add(page); continue; }
      replaced.add(page);
      entries[name] = [0, length, encoded.length];
      parts.push(encoded);
      length += encoded.length;
    }
  }
  if (!parts.length || length > 2 * 1024 * 1024) return source;
  for (const file of keep) replaced.delete(file);
  const bytes = Buffer.concat(parts), revision = createHash('sha256').update(bytes).digest('hex');
  const file = 'game-assets/assets-' + revision + '.bin';
  const index: RuntimeAssetIndex = { version: 1, entries, pages: [{ file, revision, bytes: length }] };
  return { ...source, assets: new Map(assets).set(file, bytes), wang: { index, replaced } };
}
