import textures from 'virtual:noitamap-packed-textures';

/** Cache decoded texture bytes so existing generators and offline reads share them. */
export async function downloadTerrainTexture(name: string, raw: string,
  download: (url: string) => Promise<Response>, base?: string): Promise<Response> {
  const packed = textures[name];
  if (packed && typeof DecompressionStream !== 'undefined') {
    try {
      const response = await download(base ? new URL(packed.url, base).href : packed.url);
      if (!response.ok || response.headers.get('Content-Type')?.includes('text/html'))
        throw Error('Packed texture unavailable');
      const body = await response.blob();
      // Some hosts also send Content-Encoding for .gz and fetch decodes it.
      const data = body.size === packed.bytes ? body : await new Response(
        body.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
      if (data.size !== packed.bytes) throw Error('Incomplete terrain texture');
      return new Response(data, { headers: { 'Content-Type': 'application/octet-stream' } });
    } catch { /* Older deployments and browsers can still use the original texture. */ }
  }
  return download(raw);
}
