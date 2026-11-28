import createDecoder from '@jsquash/webp/codec/dec/webp_dec.js';
import decoderModule from '@jsquash/webp/codec/dec/webp_dec.wasm';
import { supportedCamera, type Camera, type PreparedFrame } from '../../../src/guessr/clue-camera';
import { cropCluePixels } from '../../../src/guessr/clue-pixels';
import { cameraKey, openingCamera } from '../../../src/guessr/private-clue';

let decoder: ReturnType<typeof createDecoder> | undefined;
function webp() {
  return (decoder ??= createDecoder({
    noInitialRun: true,
    instantiateWasm(imports: WebAssembly.Imports, done: (instance: WebAssembly.Instance) => void) {
      const instance = new WebAssembly.Instance(decoderModule, imports);
      done(instance);
      return instance.exports;
    },
  }));
}

function verifyLosslessTile(bytes: Uint8Array, width: number, height: number) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (
    bytes.length < 25 ||
    view.getUint32(0) !== 0x52494646 ||
    view.getUint32(8) !== 0x57454250 ||
    view.getUint32(4, true) !== bytes.length - 8
  )
    throw Error('Invalid clue tile.');
  for (let p = 12; p + 8 <= bytes.length;) {
    const length = view.getUint32(p + 4, true),
      next = p + 8 + length;
    if (next > bytes.length) break;
    if (view.getUint32(p) === 0x5650384c && length >= 5 && bytes[p + 8] === 0x2f) {
      const size = view.getUint32(p + 9, true);
      if ((size & 0x3fff) + 1 === width && ((size >>> 14) & 0x3fff) + 1 === height) return;
      break;
    }
    p = next + (length % 2);
  }
  throw Error('Invalid lossless clue dimensions.');
}
async function boundedBytes(response: Response, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.ok || !response.body || Number(response.headers.get('Content-Length')) > limit)
    throw Error('Clue pixels unavailable.');
  const reader = response.body.getReader(),
    parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw Error('Clue tile too large.');
    }
    parts.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}
/** Cache only complete immutable bytes within this game. No player or request
 * promises are retained. The allowlisted root comes from the private round source. */
export class ClueImages {
  private tiles = new Map<string, ImageData>();
  private crops = new Map<string, Uint8Array<ArrayBuffer>>();
  private cropBytes = 0;
  private renderQueue: Promise<void> = Promise.resolve();
  constructor(private fetchTile: typeof fetch = (input, options) => fetch(input, options)) {}

  private async tile(frame: PreparedFrame, root: string) {
    const prefix = root.replace(/\/$/, '') + '/';
    if (
      !frame.image.startsWith(prefix) ||
      !/^[a-f0-9]{32}\.webp$/.test(frame.image.slice(prefix.length)) ||
      !Number.isInteger(frame.width) ||
      !Number.isInteger(frame.height) ||
      frame.width < 1 ||
      frame.height < 1 ||
      frame.width > 1028 ||
      frame.height > 1028
    )
      throw Error('Invalid prepared clue tile.');
    const cached = this.tiles.get(frame.image);
    if (cached) {
      if (cached.width !== frame.width || cached.height !== frame.height)
        throw Error('Inconsistent clue tile.');
      return cached;
    }
    const controller = new AbortController(),
      timer = setTimeout(() => controller.abort(), 8000);
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      const response = await this.fetchTile(frame.image, { redirect: 'manual', signal: controller.signal });
      bytes = await boundedBytes(response, frame.width * frame.height * 5 + 65536);
    } finally {
      clearTimeout(timer);
    }
    verifyLosslessTile(bytes, frame.width, frame.height);
    const tile = (await webp()).decode(bytes);
    if (!tile || tile.width !== frame.width || tile.height !== frame.height) throw Error('Invalid clue tile.');
    this.tiles.set(frame.image, tile);
    if (this.tiles.size > 8) this.tiles.delete(this.tiles.keys().next().value!);
    return tile;
  }
  async render(
    roundId: string,
    frames: PreparedFrame[],
    root: string,
    camera: Camera,
  ): Promise<Uint8Array<ArrayBuffer>> {
    if (!supportedCamera({}, camera)) throw Error('Invalid clue camera.');
    const key = roundId + '/' + cameraKey(camera);
    const ready = this.crops.get(key);
    if (ready) return ready;
    // Bound memory during a room-wide burst. Only rendering queues here.
    // Guesses and the game timer continue while an image loads.
    const job = this.renderQueue.then(() => this.renderPixels(key, frames, root, camera));
    this.renderQueue = job.then(
      () => {},
      () => {},
    );
    return job;
  }
  private async renderPixels(key: string, frames: PreparedFrame[], root: string, camera: Camera) {
    const cached = this.crops.get(key);
    if (cached) return cached;
    const pixels = await cropCluePixels(frames, camera, (frame) => this.tile(frame, root));
    const stream = new Blob([pixels]).stream().pipeThrough(new CompressionStream('deflate'));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    this.crops.set(key, compressed);
    this.cropBytes += compressed.byteLength;
    while (this.crops.size > 128 || this.cropBytes > 8 * 1024 * 1024) {
      const [old, data] = this.crops.entries().next().value!;
      this.crops.delete(old);
      this.cropBytes -= data.byteLength;
    }
    return compressed;
  }
  async opening(id: string, frames: PreparedFrame[], root: string) {
    const bytes = await this.render(id, frames, root, openingCamera);
    return { roundId: id, opening: btoa(String.fromCharCode(...bytes)) };
  }
}
