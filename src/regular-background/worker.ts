import { cellCount, grid, levels } from 'virtual:noitamap-regular-background';
import { readMapAsset } from '../asset-transfer';
import { backdropCells, chunk, firstLevel, overlap, stampBackdrop, type CaptureTile } from './tiles';

type Sheet = { data: Uint32Array; count: number };
const retained = new Map<string, Sheet>();
const pending = new Map<string, Promise<Sheet>>();
const budget = 12 * 1024 * 1024;
let retainedBytes = 0;

// Let OSD skip the worker entirely on tiles outside the generated biomes.
self.postMessage({ grid });

async function decode(blob: Blob, width: number, height: number) {
  const bitmap = await createImageBitmap(blob);
  try {
    if (bitmap.width !== width || bitmap.height !== height) throw Error('Unexpected Regular tile size');
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw Error('Background Canvas unavailable');
    ctx.drawImage(bitmap, 0, 0);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
    return { canvas, ctx, pixels, data: new Uint32Array(pixels.data.buffer) };
  } finally {
    bitmap.close();
  }
}

function sheet(url: string, size: number, count: number) {
  const hit = retained.get(url);
  if (hit) {
    retained.delete(url);
    retained.set(url, hit);
    return Promise.resolve(hit);
  }
  const queued = pending.get(url);
  if (queued) return queued;
  const read = readMapAsset(signal => fetch(url, { cache: 'force-cache', signal }), async response => {
    if (!response.ok) throw Error('Missing Regular background ' + response.status);
    return response.blob();
  }, { idleMs: 12_000 }).then(async blob => {
    const { data, canvas } = await decode(blob, size, size * count);
    canvas.width = 0;
    const result = { data, count };
    retained.set(url, result);
    retainedBytes += data.byteLength;
    while (retainedBytes > budget && retained.size) {
      const oldest = retained.keys().next().value!;
      retainedBytes -= retained.get(oldest)!.data.byteLength;
      retained.delete(oldest);
    }
    return result;
  }).finally(() => pending.delete(url));
  pending.set(url, read);
  return read;
}

async function paint(tile: CaptureTile, blob: Blob, width: number, height: number) {
  const cells = backdropCells(grid, tile, width, height);
  if (!cells.length) return;
  const size = 2 ** (tile.level - firstLevel);
  const urls = levels[tile.level - firstLevel];
  if (width > chunk + 2 * overlap || height > chunk + 2 * overlap) throw Error('Invalid capture dimensions');
  // Do not hold decoded captures while a slow connection fetches the art.
  const pages = urls.length === 1 ? [0] : [...new Set(cells.map(cell => cell.tile))];
  const artwork = new Map<number, Sheet>();
  await Promise.all(pages.map(async page => {
    artwork.set(page, await sheet(urls[page], size, urls.length === 1 ? cellCount : 1));
  }));
  const base = await decode(blob, width, height);
  for (const cell of cells) {
    const { data, count } = artwork.get(urls.length === 1 ? 0 : cell.tile)!;
    const index = urls.length === 1 ? cell.tile : 0;
    if (index >= count) throw Error('Missing background square');
    const start = size * size * index;
    stampBackdrop(base.data, width, cell, data.subarray(start, start + size * size), size);
  }
  base.ctx.putImageData(base.pixels, 0, 0);
  return base.canvas.transferToImageBitmap();
}

self.onmessage = async ({ data }: MessageEvent<{
  id: number; tile: CaptureTile; blob: Blob; width: number; height: number;
}>) => {
  const { id, tile, blob, width, height } = data;
  try {
    const bitmap = await paint(tile, blob, width, height);
    self.postMessage({ id, bitmap }, { transfer: bitmap ? [bitmap] : [] });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  }
};
