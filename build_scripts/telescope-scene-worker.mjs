import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import sharp from "sharp";
import { installNativeTerrainEnvironment } from "./native-terrain-environment.mjs";

// Keep the native encoder in the build worker, outside the browser bundle.
async function encodeFlat(flat) {
  const webp = await sharp(flat.bytes)
    .webp({ lossless: true, exact: true, effort: 4 })
    .toBuffer();
  if (webp.length >= flat.bytes.length) return flat;
  const [png, decoded] = await Promise.all([
    sharp(flat.bytes).ensureAlpha().raw().toBuffer(),
    sharp(webp).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
  ]);
  if (decoded.info.width !== flat.width || decoded.info.height !== flat.height ||
      !decoded.data.equals(png))
    throw new Error("Lossless scene conversion changed pixels");
  return { ...flat, format: "webp", bytes: new Uint8Array(webp) };
}

const env = installNativeTerrainEnvironment({
  ...workerData,
  workerScript: new URL("./native-terrain-worker.mjs", import.meta.url),
});
let result;
try {
  const { bakeScenePack } = await import(
    pathToFileURL(resolve(workerData.bundle, "scenes.js")).href
  );
  result = await bakeScenePack(workerData.fullPixels, workerData.provenance, encodeFlat);
  await env.waitImages();
} catch (error) {
  result = { error: error.stack };
} finally {
  env.close();
}
parentPort.postMessage(result, result.bytes
  ? [result.bytes.buffer, ...(result.pixelPack ? [result.pixelPack.buffer] : [])] : []);
parentPort.close();
