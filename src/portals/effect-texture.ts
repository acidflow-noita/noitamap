import effects from 'virtual:noitamap-packed-effects';

/** The GPU expects the original RGBA bytes. Hosts may already decode .gz files. */
export async function loadEffectTexture(kind: 'portal' | 'sun', original: URL, signal?: AbortSignal): Promise<ArrayBuffer> {
  const packed = effects[kind + '-effects.bin'];
  if (packed && typeof DecompressionStream === 'function') {
    try {
      const response = await fetch(packed.url, { signal });
      if (!response.ok || !response.body || response.headers.get('Content-Type')?.includes('text/html'))
        throw Error('Packed effect unavailable');
      const body = await response.blob();
      const decoded = body.size === packed.bytes ? await body.arrayBuffer()
        : await new Response(body.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
      if (decoded.byteLength !== packed.bytes) throw Error('Unexpected effect texture size');
      return decoded;
    } catch (error) {
      if (signal?.aborted) throw error;
    }
  }
  const response = await fetch(original, { signal });
  if (!response.ok || response.headers.get('Content-Type')?.includes('text/html'))
    throw Error(`${kind} resources: HTTP ${response.status}`);
  return response.arrayBuffer();
}
