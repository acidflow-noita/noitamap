import { parentPort, workerData } from "node:worker_threads";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { saveCore, makeParent, writeOverlap, atomicWrite, TILE } from "./terrain-pyramid.mjs";
import { liquidMaskCheckpointPath, encodeLiquidMaskCheckpoint } from "./baked-world-metadata.mjs";
import { pathToFileURL } from "node:url";
import { deserialize, serialize } from "node:v8";
import sharp from "sharp";
import { createNativeGLES } from "./native-gles.mjs";
import { installNativeTerrainEnvironment } from "./native-terrain-environment.mjs";
const gpu = workerData.role === "render" && workerData.backend === "gpu"
  ? createNativeGLES({ requireHardware: workerData.allowSoftwareGpu !== true }) : null;
const env = installNativeTerrainEnvironment({
  ...workerData,
  workerScript: new URL(import.meta.url),
  fullPixels: true,
});
try {
  if (workerData.role === "render" && workerData.backend === "gpu") {
    const nativeCreate = document.createElement.bind(document);
    document.createElement = (tag) => tag.toLowerCase() === "canvas" ? gpu.createCanvas() : nativeCreate(tag);
  }
  if (workerData.role === "web-worker") {
    globalThis.postMessage = (data, transfers = []) =>
      parentPort.postMessage(data, transfers);
    await import(pathToFileURL(workerData.entry).href);
    parentPort.on("message", (data) => globalThis.onmessage({ data }));
    parentPort.postMessage({ __ready: true });
  } else {
    const api = await import(pathToFileURL(workerData.entry).href);
    if (workerData.role === "prepare") {
      const snapshot = await api.prepareBake(workerData.seed, workerData.mode, workerData.archivedSkyStartedAt,
        workerData.powders, workerData.basins, workerData.backend);
      await env.waitImages();
      env.restoreProcess();
      let patchSelection;
      if (workerData.patchScope) {
        const { selectPatchChunks, patchDecorCells } = await import("./terrain-patch.mjs");
        const { bakeWorldSpans } = await import("./baked-world-metadata.mjs");
        const { biomes } = JSON.parse(await readFile(resolve(workerData.root, "lib/noita-telescope-vm/data/biome_flags.json"), "utf8"));
        patchSelection = selectPatchChunks(workerData.patchScope, snapshot, bakeWorldSpans(snapshot), biomes);
        snapshot.decor.cells = patchDecorCells(patchSelection, snapshot);
      }
      const decorDir = workerData.snapshot + ".decor";
      await mkdir(decorDir, { recursive: true });
      let done = 0;
      for (const cell of snapshot.decor.cells) {
        const url = await api.exportBakeDecoration(cell.cx, cell.cy);
        if (!url)
          throw new Error(`Missing decoration cell ${cell.cx},${cell.cy}`);
        await writeFile(
          `${decorDir}/${cell.cx}_${cell.cy}.png`,
          Buffer.from(url.split(",")[1], "base64"),
        );
        if (++done % 100 === 0)
          console.log(
            `[full-pixel bake] decorations ${done}/${snapshot.decor.cells.length}`,
          );
      }
      await writeFile(workerData.snapshot, serialize(snapshot));
      parentPort.postMessage({
        type: "prepared",
        seed: snapshot.seed,
        width: snapshot.width,
        height: snapshot.height,
        version: snapshot.version,
        patchSelection,
      });
      env.close();
    } else {
      const snapshot =
        workerData.role === "render"
          ? deserialize(await readFile(workerData.snapshot))
          : null;
      const renderer = snapshot ? await api.openBakeRenderer(snapshot, workerData.backend || "cpu") : null;
      env.restoreProcess();
      sharp.concurrency(1);
      // The uppermost 15 pixels cross into the chunk above the altar.
      // Index both tile origins so all other jobs skip the atlas entirely.
      const basins = snapshot?.basins, byRow = new Map();
      for (const room of basins?.rooms ?? []) {
        for (let y = Math.floor(room.y / TILE) * TILE; y < room.y + basins.height; y += TILE) {
          if (!byRow.has(y)) byRow.set(y, []);
          byRow.get(y).push(room);
        }
      }
      let atlas;
      async function underlay(pixels, job, room) {
        const { width, height, sheetHeight } = basins;
        if (!atlas) {
          const file = resolve(workerData.root, "src/liquids/assets/basin-backdrops.webp");
          const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          if (info.width !== width || info.height !== sheetHeight || info.channels !== 4)
            throw Error("Unexpected basin sheet dimensions");
          atlas = data;
        }
        // Keep the terrain and settled powders in front of the atlas.
        const x0 = Math.max(room.x, job.x), x1 = Math.min(room.x + width, job.x + job.width);
        const y0 = Math.max(room.y, job.y), y1 = Math.min(room.y + height, job.y + job.height);
        for (let y = y0; y < y1; y++) {
          let s = ((room.sourceY + y - room.y) * width + x0 - room.x) * 4;
          let d = ((y - job.y) * job.width + x0 - job.x) * 4;
          for (let x = x0; x < x1; x++, s += 4, d += 4) {
            const a = pixels[d + 3], wa = atlas[s + 3] * (255 - a);
            if (!wa) continue;
            const total = a * 255 + wa;
            for (let c = 0; c < 3; c++)
              pixels[d + c] = Math.round((pixels[d + c] * a * 255 + atlas[s + c] * wa) / total);
            pixels[d + 3] = Math.round(total / 255);
          }
        }
      }
      const decorCache = new Map();
      async function decorate(pixels, job, mask) {
        if (!snapshot?.decor) return pixels;
        const size = snapshot.decor.cellSize,
          dir = workerData.snapshot + ".decor";
        const allowed = new Set(
          snapshot.decor.cells.map((c) => `${c.cx}_${c.cy}`),
        );
        for (
          let cy = Math.floor(job.y / size);
          cy <= Math.floor((job.y + job.height - 1) / size);
          cy++
        )
          for (
            let cx = Math.floor(job.x / size);
            cx <= Math.floor((job.x + job.width - 1) / size);
            cx++
          ) {
            const key = `${cx}_${cy}`;
            if (!allowed.has(key)) continue;
            let image = decorCache.get(key);
            if (!image) {
              const { data, info } = await sharp(
                await readFile(resolve(dir, key + ".png")),
              )
                .ensureAlpha()
                .raw()
                .toBuffer({ resolveWithObject: true });
              image = { data, width: info.width, height: info.height };
              decorCache.set(key, image);
              while (decorCache.size > 6)
                decorCache.delete(decorCache.keys().next().value);
            }
            const x0 = Math.max(job.x, cx * size),
              x1 = Math.min(job.x + job.width, (cx + 1) * size),
              y0 = Math.max(job.y, cy * size),
              y1 = Math.min(job.y + job.height, (cy + 1) * size);
            for (let y = y0; y < y1; y++)
              for (let x = x0; x < x1; x++) {
                const s = ((y - cy * size) * image.width + x - cx * size) * 4,
                  d = ((y - job.y) * job.width + x - job.x) * 4,
                  a = image.data[s + 3];
                if (!a) continue;
                // These sprites are already part of a Daily leaf. Never
                // refract their pixels when they overlap a liquid cell.
                if (mask) mask[d / 4] = 0;
                const wa = pixels[d + 3] * (255 - a),
                  total = a * 255 + wa;
                for (let c = 0; c < 3; c++)
                  pixels[d + c] = Math.round(
                    (image.data[s + c] * a * 255 + pixels[d + c] * wa) / total,
                  );
                pixels[d + 3] = Math.round(total / 255);
              }
          }
        return pixels;
      }
      parentPort.postMessage({ type: "ready", gpu: gpu?.info });
      parentPort.on("message", async (job) => {
        try {
          if (job.kind === "shutdown") {
            gpu?.dispose();
            env.close();
            parentPort.postMessage({ type: "closed" });
            parentPort.close();
            return;
          }
          if (job.kind === "render") {
            await renderer.prepareTile?.(job.x, job.y, job.width, job.height);
            // The renderer already resolves the final terrain and scene
            // material IDs in its edge pass. Capture them before reduction.
            const mask = job.liquidMask ? new Uint8Array(job.width * job.height) : undefined;
            const pixels = renderer.render(job.x, job.y, job.width, job.height, mask);
            const rooms = job.height === TILE && job.y % TILE === 0 ? byRow.get(job.y) : basins?.rooms;
            if (rooms) for (const room of rooms)
              if (room.x < job.x + job.width && room.x + basins.width > job.x &&
                  room.y < job.y + job.height && room.y + basins.height > job.y)
                await underlay(pixels, job, room);
            await decorate(pixels, job, mask);
            await saveCore(job.path, pixels, job.width, job.height);
            if (mask) await atomicWrite(liquidMaskCheckpointPath(job.path), encodeLiquidMaskCheckpoint(job, mask));
          } else if (job.kind === "parent") await makeParent(job);
          else if (job.kind === "overlap") await writeOverlap(job);
          else throw new Error(`Unknown bake task ${job.kind}`);
          parentPort.postMessage({ type: "done", id: job.id, renderStats: renderer?.stats?.() });
        } catch (error) {
          parentPort.postMessage({
            type: "error",
            id: job.id,
            error: error.stack,
          });
        }
      });
    }
  }
} catch (error) {
  parentPort.postMessage({ type: "error", error: error.stack });
  env.close();
}
