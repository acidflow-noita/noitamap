// PNG encoders and decoders can round premultiplied color differently across
// browsers. Store the actual canvas samples for translucent scenes. Opaque
// artwork and fully transparent cutouts can use the ordinary PNG decoder.
const rgba = 'application/x-noitamap-rgba';
const deflated = 'application/x-noitamap-rgba-deflate';
const maxBytes = 64 * 1024 * 1024; // Same limit as the decoded scene cache.

/** Transfer display ownership once. A painter may pause cache readback
 * until the other display bitmaps on that worker have been published. */
export type PublishBitmap = (bitmap: ImageBitmap, width: number, height: number, kind: 'composite' | 'fallback') => void | Promise<void>;

function sizeOf(width: number, height: number) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 1 || height < 1 || width * height > maxBytes / 4)
    throw Error('Invalid cached scene dimensions');
  return width * height * 4;
}

export async function encodeSceneBitmap(ctx: OffscreenCanvasRenderingContext2D): Promise<Blob | null> {
  const { canvas } = ctx;
  const { width, height } = canvas;
  if (ctx.isContextLost?.() || width * height > maxBytes / 4) return null;
  const { data } = ctx.getImageData(0, 0, width, height);
  for (let i = 3; i < data.length; i += 4) {
    if (!data[i] || data[i] === 255) continue;
    return encodeScenePixels(data);
  }
  return canvas.convertToBlob({ type: 'image/png' });
}

/** Cache RGBA directly when the painter already has its exact source pixels. */
export async function encodeScenePixels(data: Uint8ClampedArray<ArrayBuffer>) {
  const raw = new Blob([data], { type: rgba });
  if (typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined') {
    try {
      const stream = raw.stream().pipeThrough(new CompressionStream('deflate'));
      const packed = await new Response(stream).blob();
      if (packed.size < raw.size) return packed.slice(0, packed.size, deflated);
    } catch { /* The raw samples are already usable. */ }
  }
  return raw;
}

export async function decodeSceneBitmap({ blob, width, height }: { blob: Blob; width: number; height: number }) {
  if (blob.type !== rgba && blob.type !== deflated) return createImageBitmap(blob);
  const size = sizeOf(width, height);
  if (!blob.size || blob.size > size || (blob.type === rgba && blob.size !== size))
    throw Error('Invalid cached scene size');
  let pixels: Uint8ClampedArray<ArrayBuffer>;
  if (blob.type === rgba) {
    pixels = new Uint8ClampedArray(await blob.arrayBuffer());
  } else {
    const reader = blob.stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    pixels = new Uint8ClampedArray(size);
    let offset = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.length > size - offset) {
        void reader.cancel().catch(() => {});
        throw Error('Oversized cached scene');
      }
      pixels.set(value, offset);
      offset += value.length;
    }
    if (offset !== size) throw Error('Incomplete cached scene');
  }
  return createImageBitmap(new ImageData(pixels, width, height));
}
