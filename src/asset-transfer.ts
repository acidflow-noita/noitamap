/** Only for idempotent map assets. The caller consumes the entire response
 * before it can enter a cache. A replacement starts from byte zero. */
type Monitor = (response: Response, onProgress?: (time: number) => void) => Response;
export type AssetRequest = (signal: AbortSignal, monitor: Monitor, canRetry: boolean) => Promise<Response>;

export async function readMapAsset<T>(
  request: AssetRequest,
  consume: (response: Response) => Promise<T>,
  { idleMs = 30_000, retry = true, signal }: { idleMs?: number; retry?: boolean; signal?: AbortSignal } = {},
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const cancel = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    // One timer per transfer. Large files can take much longer than the
    // stall limit when artwork, tiles and workers share a slow connection.
    let progress = performance.now();
    const check = () => {
      const left = idleMs - (performance.now() - progress);
      if (left > 0) timer = setTimeout(check, Math.ceil(left));
      else controller.abort(new DOMException('Map asset transfer stalled', 'TimeoutError'));
    };
    let timer = setTimeout(check, idleMs);
    // Texture decoders consume a packed response inside the request. Watch
    // that stream too, without wrapping a caller-monitored response twice.
    let watched: Response | undefined;
    const monitor: Monitor = (response, onProgress) => {
      if (response === watched) return response;
      progress = performance.now();
      if (!response.ok || !response.body || typeof TransformStream !== 'function') return response;
      const stream = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, output) {
          if (chunk.length) {
            progress = performance.now();
            onProgress?.(progress);
          }
          output.enqueue(chunk);
        },
      });
      return watched = new Response(response.body.pipeThrough(stream, { signal: controller.signal }), response);
    };
    try {
      const response = await request(controller.signal, monitor, retry && attempt === 0);
      const value = await consume(monitor(response));
      controller.signal.throwIfAborted();
      return value;
    } catch (error) {
      signal?.throwIfAborted();
      // When a server closes a partial response, Chromium throws TypeError
      // and Firefox can report AbortError even with a live caller signal.
      const name = (error as Error)?.name;
      const interrupted = controller.signal.aborted || error instanceof TypeError ||
        name === 'TimeoutError' || (watched && name === 'AbortError');
      controller.abort();
      if (!retry || attempt || !interrupted || globalThis.navigator?.onLine === false) throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }
}
