import textures from 'virtual:noitamap-packed-textures';

/** The palette holds literal RGBA. Copy native words to preserve all four
 * bytes on either byte order, including invisible material colors. */
function expandAtlas(data: ArrayBuffer, size: number, colors: number) {
  const pixels = size / 4, low = colors * 4, high = low + pixels;
  if (!Number.isInteger(pixels) || !Number.isInteger(colors) || colors < 1 || colors > 65536
    || data.byteLength !== high + pixels) throw Error('Invalid material palette');
  const palette = new Uint32Array(data, 0, colors), bytes = new Uint8Array(data);
  const output = new Uint32Array(pixels);
  for (let i = 0; i < pixels; i++) {
    const index = bytes[low + i] | (bytes[high + i] << 8);
    if (index >= colors) throw Error('Invalid material texel');
    output[i] = palette[index];
  }
  // Hand ownership of the new byte view to the cache without constructing a
  // second copy of the full atlas in the Response constructor.
  return new ReadableStream<Uint8Array>({ start(controller) {
    controller.enqueue(new Uint8Array(output.buffer));
    controller.close();
  } });
}

/** Cache decoded texture bytes so existing generators and offline reads share them. */
export async function downloadTerrainTexture(name: string, raw: string,
  download: (url: string) => Promise<Response>, base?: string, canRetry = false): Promise<Response> {
  const packed = textures[name];
  if (packed && typeof DecompressionStream !== 'undefined') {
    let received = false;
    try {
      const response = await download(base ? new URL(packed.url, base).href : packed.url);
      if (!response.ok || response.headers.get('Content-Type')?.includes('text/html'))
        throw Error('Packed texture unavailable');
      const body = await response.blob();
      received = true;
      // Some hosts also send Content-Encoding for .gz and fetch decodes it.
      const length = packed.palette ? packed.palette * 4 + packed.bytes / 2 : packed.bytes;
      const decoded = body.size === length ? body : new Response(body.stream().pipeThrough(new DecompressionStream('gzip')));
      const data = packed.palette ? expandAtlas(await decoded.arrayBuffer(), packed.bytes, packed.palette)
        : decoded instanceof Blob ? decoded : await decoded.blob();
      if (data instanceof Blob && data.size !== packed.bytes) throw Error('Incomplete terrain texture');
      return new Response(data, { headers: { 'Content-Type': 'application/octet-stream' } });
    } catch (error) {
      // Retrying a partial packed transfer costs a fraction of a raw atlas.
      // Missing, unsupported or corrupt packs still use the original file.
      const name = (error as Error)?.name;
      if (canRetry && !received && (error instanceof TypeError || name === 'AbortError' || name === 'TimeoutError'))
        throw error;
    }
  }
  return download(raw);
}
