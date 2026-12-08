import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { createCanvas, ImageData } from "@napi-rs/canvas";
import { createNativeGLES } from "../../build_scripts/native-gles.mjs";
import { installNativeTerrainEnvironment } from "../../build_scripts/native-terrain-environment.mjs";

// Delegate ordinary generation workers to the existing native harness.
if (
  workerData.role === "web-worker" &&
  !workerData.entry.includes("instant-terrain-worker-")
) {
  await import("../../build_scripts/native-terrain-worker.mjs");
} else {
  let graphics, environment;
  try {
    graphics = createNativeGLES({ softwareOnly: true });
    environment = installNativeTerrainEnvironment({
      ...workerData,
      fullPixels: true,
      workerScript: new URL(import.meta.url),
    });
    const create = document.createElement.bind(document);
    const gpuCanvas = (width = 1, height = 1) => {
      const canvas = graphics.createCanvas(width, height);
      canvas.transferToImageBitmap = () => {
        // N-API canvas owns an external ArrayBuffer; Node cannot transfer it.
        const pixels = new Uint8ClampedArray(
          canvas
            .getContext("2d")
            .getImageData(0, 0, canvas.width, canvas.height).data,
        );
        const bitmap = createCanvas(canvas.width, canvas.height);
        bitmap.getContext('2d').putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0);
        bitmap.pixels = pixels;
        bitmap.close = () => { bitmap.width = bitmap.height = 0; };
        return bitmap;
      };
      return canvas;
    };
    document.createElement = (tag) =>
      tag === "canvas" ? gpuCanvas() : create(tag);
    if (workerData.role === "web-worker") {
      globalThis.OffscreenCanvas = class {
        constructor(width, height) {
          return gpuCanvas(width, height);
        }
      };
      let archivesAllowed = false;
      const fetch = globalThis.fetch;
      globalThis.fetch = (url, ...args) => {
        if (!archivesAllowed)
          throw new Error(
            `Shader prewarm unexpectedly fetched an asset: ${url}`,
          );
        return fetch(url, ...args);
      };
      globalThis.postMessage = (data, transfer = []) => {
        if (data.bitmap) {
          const { width, height, pixels } = data.bitmap;
          data.bitmap = { width, height, pixels };
          transfer = [pixels.buffer];
        }
        parentPort.postMessage(data, transfer);
      };
      await import(pathToFileURL(workerData.entry).href);
      parentPort.on("message", (data) => {
        if (data.type === "init") archivesAllowed = true;
        globalThis.onmessage({ data });
      });
      parentPort.postMessage({ __ready: true });
    } else {
      globalThis.OffscreenCanvas = class {
        constructor(width, height) {
          const canvas = createCanvas(width, height);
          canvas.transferToImageBitmap = () => {
            const bitmap = createCanvas(canvas.width, canvas.height);
            bitmap.getContext("2d").drawImage(canvas, 0, 0);
            bitmap.close = () => { bitmap.width = bitmap.height = 0; };
            return bitmap;
          };
          return canvas;
        }
      };
      const BrowserWorker = globalThis.Worker;
      globalThis.__terrainWorkerMessages = {};
      globalThis.Worker = class extends BrowserWorker {
        constructor(...args) {
          super(...args);
          const send = this.postMessage;
          this.postMessage = (data, ...transfers) => {
            if (data.type) globalThis.__terrainWorkerMessages[data.type] =
              (globalThis.__terrainWorkerMessages[data.type] ?? 0) + 1;
            return send(data, ...transfers);
          };
          let callback;
          Object.defineProperty(this, "onmessage", {
            get: () => (event) => {
              const source = event.data.bitmap;
              if (source?.pixels) {
                const canvas = createCanvas(source.width, source.height);
                canvas
                  .getContext("2d")
                  .putImageData(
                    new ImageData(source.pixels, source.width, source.height),
                    0,
                    0,
                  );
                canvas.close = () => {
                  canvas.width = canvas.height = 0;
                };
                event.data.bitmap = canvas;
              }
              callback?.(event);
            },
            set: (value) => {
              callback = value;
            },
          });
        }
      };
      const api = await import(pathToFileURL(workerData.entry).href);
      const result = await api.verifyInstantTerrainWorker();
      await environment.waitImages();
      parentPort.postMessage({
        ...result,
        graphics: graphics.info,
        diagnostics: environment.diagnostics,
      });
      environment.close();
      graphics.dispose();
      parentPort.close();
    }
  } catch (error) {
    if (workerData.role === "web-worker") {
      environment?.close();
      graphics?.dispose();
      throw error;
    }
    parentPort.postMessage({ error: error.stack });
    environment?.close();
    graphics?.dispose();
    parentPort.close();
  }
}
