import { painterFromArchive } from "./art";
import { SkyMatte, type MatteRect } from "./matte";
import { startingSky } from "./start-state";

export interface SkySetup {
  seed: number;
  ngPlus: number;
  startedAt: number;
}
type Request =
  | { type: "start"; setup: SkySetup }
  | { type: "paint" | "moon"; rect: MatteRect; id: number };

async function asset(url: URL) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw Error("Sky asset unavailable: " + res.status);
  return res;
}
async function unpack(url: URL) {
  const response = await asset(url);
  return new Response(
    response.body!.pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
}
async function prepare({ seed, ngPlus, startedAt }: SkySetup) {
  const state = startingSky(seed, ngPlus, new Date(startedAt));
  const [matte, paint] = await Promise.all([
    unpack(new URL("./regular-matte.bin", import.meta.url)).then(
      (bytes) =>
        new SkyMatte(bytes, () =>
          unpack(new URL("./regular-matte-fine.bin", import.meta.url)),
        ),
    ),
    asset(new URL("./sky-art.bin", import.meta.url)).then((res) =>
      painterFromArchive(res, state),
    ),
  ]);
  return { matte, paint };
}
let sky: Awaited<ReturnType<typeof prepare>>;
self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    if (data.type === "start") {
      sky = await prepare(data.setup);
      self.postMessage({ ready: true });
      return;
    }
    const { width, height } = data.rect;
    const alpha = data.type === "moon" ? new Uint8Array(width * height).fill(255) : await sky.matte.raster(data.rect);
    if (!alpha) {
      self.postMessage({ id: data.id });
      return;
    }
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("Sky canvas unavailable");
    ctx.putImageData(
      new ImageData(sky.paint(data.rect, alpha), width, height),
      0,
      0,
    );
    const bitmap = canvas.transferToImageBitmap();
    self.postMessage({ id: data.id, bitmap }, { transfer: [bitmap] });
  } catch (error) {
    self.postMessage({
      id: data.type === "start" ? undefined : data.id,
      error: String(error),
    });
  }
};
