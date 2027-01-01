#!/usr/bin/env node
/** Complete GPU-independent daily bake. One seed generation, bounded native
 * workers, exact RGBA mip reduction, lossless tiles and validated publication. */
import { build } from "vite";
import { Worker } from "node:worker_threads";
import { spawn } from "node:child_process";
import { resolve, join } from "node:path";
import {
  mkdir,
  writeFile,
  readFile,
  readdir,
  mkdtemp,
  rename,
  rm,
  stat,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { deserialize } from "node:v8";
import { createHash } from "node:crypto";
import { availableParallelism, totalmem } from "node:os";
import {
  bakeWorldSpans, createBakedWorldMetadata, readBakedWorldMetadata, writeBakedWorldMetadata, REPORT_INVENTORY_VERSION,
  completeLiquidMaskCheckpoint, readBakedWorldLiquidMask, writeBakedWorldLiquidMask,
} from "./baked-world-metadata.mjs";
import {
  TILE,
  OVERLAP,
  maxLevel,
  levelSize,
  coreShape,
  corePath,
  completeFile,
  atomicWrite,
} from "./terrain-pyramid.mjs";

import { writeBakedTileIndex } from "./baked-tile-index.mjs";
import { writeGenerationPack } from "./baked-generation-pack.mjs";
import { MOON_LAYER_VERSION } from "../src/telescope/quest-moon.ts";
import { BAKED_PLACEMENT_VERSION } from "../src/telescope/baked-placements.ts";
import { bakedSkyOverviewName, skyOverviewVersion } from "../src/sky/overview.ts";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, "").split("=");
    return [k, v.length ? v.join("=") : true];
  }),
);
const mode = String(args.mode ?? "regular");
if (!["regular", "nightmare", "ng-plus", "classic"].includes(mode)) throw new Error("Unsupported bake mode: " + mode);
const capture = mode === "classic" ? "regular" : mode;
const dailyMasks = mode === "regular";
if (mode === "classic" && (typeof args.seed !== "string" || !/^\d+$/.test(args.seed) || args["patch-from"]))
  throw new Error("A classic map requires a full bake with an explicit --seed");
const backend = String(args.backend || "cpu");
if (!["cpu", "gpu"].includes(backend)) throw new Error("backend must be cpu or gpu");
let gpuInfo = null;
if (backend === "gpu") {
  const { createNativeGLES } = await import("./native-gles.mjs");
  const probe = createNativeGLES({ requireHardware: true });
  gpuInfo = probe.info;
  console.log("[GPU preflight]", JSON.stringify(gpuInfo));
  probe.dispose();
}
const out = resolve(String(args.out || "optional_data/full-pixel-bake"));
const baseline = args["patch-from"] ? resolve(String(args["patch-from"])) : null;
if (!baseline && (args["patch-scope"] || args["patch-slot"])) throw Error("Missing --patch-from");
let scope, calendarTime, archivedSkyStartedAt;
let powders = mode === "regular" && backend === "cpu";
let basins = mode === "regular";
if (baseline) {
  if (!args.seed || !args["patch-scope"] || args.world || args["prepare-only"] || backend !== "cpu")
    throw Error("A patch needs --seed, --patch-from and --patch-scope with the CPU renderer");
  if (out === baseline || out.startsWith(baseline + "/") || baseline.startsWith(out + "/"))
    throw Error("Patch work and archived bake must use separate directories");
  scope = JSON.parse(args["patch-scope"]);
  // Preserve the rest of an archived publication when patching unrelated
  // chunks. Old tile pyramids have no powder pass outside the patch.
  const archived = JSON.parse(await readFile(resolve(baseline, "middle/manifest.json"), "utf8"));
  powders &&= archived.powderVersion === 1;
  basins &&= !!archived.basinVersion;
  const { calendar, skyStartedAt } = JSON.parse(await readFile(resolve(baseline, "middle/generation.json"), "utf8"));
  const fields = ["year", "month", "day", "hour", "minute", "second"];
  if (!fields.every(k => Number.isInteger(calendar?.[k]))) throw Error("Archive lacks its original generator calendar; use a full bake");
  calendarTime = new Date(calendar.year, calendar.month - 1, calendar.day, calendar.hour, calendar.minute, calendar.second).getTime();
  if (skyStartedAt !== undefined && !Number.isSafeInteger(skyStartedAt))
    throw Error("Invalid sky timestamp in the archived generation");
  archivedSkyStartedAt = skyStartedAt;
}
let seed = Number(args.seed ?? (mode === "nightmare" ? 786433191 : NaN));
if (!Number.isInteger(seed))
  seed = Number(
    (
      await (
        await fetch("https://daily-seed.acidflow.stream/current_seed.txt")
      ).text()
    ).trim(),
  );
if (!Number.isInteger(seed) || seed < 0 || seed > 4294967295)
  throw new Error("Invalid seed");
const requested = Number(
  args.concurrency ||
    process.env.TERRAIN_CONCURRENCY ||
    Math.max(1, availableParallelism() - 2),
);
if (!Number.isSafeInteger(requested) || requested < 1)
  throw new Error("concurrency must be a positive integer");
const limit = Math.max(
  1,
  Math.min(
    availableParallelism(),
    Math.floor(totalmem() / 1024 ** 3 / 1.5),
    requested,
  ),
);
const start = Date.now();
const metrics = { backend, gpu: gpuInfo, resumed: !!args.resume, phases: [], renderWorkers: backend === "gpu" ? 1 : limit, cpuWorkers: limit };
let preparationStart = Date.now();
const log = (message) =>
  console.log(
    `[full-pixel bake +${((Date.now() - start) / 1000).toFixed(1)}s] ${message}`,
  );
// CI invokes this CLI directly after npm ci --ignore-scripts, bypassing the
// website's prebuild steps. Validate/reuse or rebuild both scene packs before
// Vite loads their manifest. A child keeps the prep CLI's early exit isolated.
log("ensuring prepared Telescope scene assets");
await new Promise((done, reject) => {
  const child = spawn(process.execPath, [resolve(root, "build_scripts/build-telescope-scenes.mjs")], {
    cwd: root,
    stdio: "inherit",
  });
  child.once("error", reject);
  child.once("close", (code, signal) => {
    if (code === 0) done();
    else reject(new Error(`Telescope scene preparation failed (${signal || code})`));
  });
});
await mkdir(out, { recursive: true });
const bundle = resolve(out, "runtime"),
  snapshot = resolve(out, "generation.bin");
await build({
  configFile: resolve(root, "vite.config.ts"),
  logLevel: "error",
  build: {
    outDir: bundle,
    minify: true,
    rollupOptions: {
      input: resolve(root, "src/telescope/bake-entry.ts"),
      preserveEntrySignatures: "strict",
      output: {
        entryFileNames: "bake.js",
        manualChunks: (id) => {
          if (/upng|UPNG|pako/.test(id)) return "png-codecs";
          if (id.includes("preload-helper")) return "bootstrap";
          if (
            id.includes("/src/") &&
            /terrain-assets|telescope-asset|zip-extraction-shim|data-archive|png-decode|full-pixel-data|renderer_settings/.test(
              id,
            )
          )
            return "data-runtime";
          if (id.includes("/lib/noita-telescope-vm/js/"))
            return "telescope-full-pixels";
          if (id.includes("/lib/noita-telescope/js/"))
            return "telescope-legacy";
          if (id.includes("node_modules")) return "vendor";
          return undefined;
        },
      },
    },
  },
});
const entry = resolve(bundle, "bake.js");
const workerFile = new URL("./native-terrain-worker.mjs", import.meta.url);
async function prepare() {
  log(`preparing seed ${seed} once (no browser/GPU)`);
  return new Promise((resolveResult, reject) => {
    const worker = new Worker(workerFile, {
      workerData: { role: "prepare", root, bundle, entry, seed, mode, snapshot, powders, basins, backend, calendarTime, archivedSkyStartedAt, patchScope: scope },
    });
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      reject(error);
    };
    worker.on("error", fail);
    worker.on("exit", (code) => {
      if (!settled)
        fail(new Error(`Preparation exited without a result (${code})`));
    });
    worker.on("message", (m) => {
      if (m.type === "prepared") {
        settled = true;
        resolveResult(m);
        void worker.terminate();
      } else if (m.type === "error") fail(new Error(m.error));
    });
  });
}
const fingerprint = createHash("sha256");
fingerprint.update(powders ? "settled-powders-v1" : "raw-powders");
fingerprint.update(basins ? "seed-basins" : "no-basins");
if (basins) fingerprint.update(backend);
for (const directory of [
  "src/telescope",
  "src/telescope/starting-equipment",
  "src/worldgen",
  "lib/noita-telescope-vm/js",
  "lib/noita-telescope-vm/js/engine_resolve",
  "lib/noita-telescope-vm/js/gl",
  "build_scripts",
]) {
  for (const name of (await readdir(resolve(root, directory))).sort()) {
    if (!/\.(ts|js|mjs|cjs)$/.test(name)) continue;
    fingerprint.update(directory + "/" + name);
    fingerprint.update(await readFile(resolve(root, directory, name)));
  }
}
for (const file of [
  "src/report-inventory.ts",
  ...(basins ? ["src/liquids/basin-art.ts", "src/liquids/basin-placements.ts",
    "src/liquids/entrance-pixels.ts", "src/liquids/simulation/entrance-gravity.ts",
    "src/liquids/simulation/entrance-samples.ts",
    "src/liquids/static-sources.json", "src/liquids/assets/basin-backdrops.webp"] : []),
  "src/liquids/mask-codec.ts",
  "src/liquids/materials.ts",
  "src/liquids/simulation/powder.ts",
  "src/liquids/simulation/boundary.ts",
  "src/liquids/simulation/temple-roofs.ts",
  "src/liquids/simulation/solver.ts",
  "src/liquids/simulation/kernel.wasm",
  "src/telescope/material-movement.json",
  "src/telescope/material-flow.json",
  "src/telescope/scene-liquid-palette.json",
  "package-lock.json",
  "public/data.zip",
  "public/assets/full_materials.json",
  "public/wang_tiles.zip",
  "public/pixel_scenes.zip",
  "lib/noita-telescope-vm/data/material_atlas.bin",
  "lib/noita-telescope-vm/data/material_atlas.json",
  ...["art.ts", "biome-grade.ts", "mountain-panorama.ts", "overview.ts", "parallax.ts", "start-state.ts",
    "sky-art.bin", capture + "-sky-overview.bin"].map(file => "src/sky/" + file),
])
  fingerprint.update(await readFile(resolve(root, file)));
const codeHash = fingerprint.digest("hex").slice(0, 16);
let prepared;
if (args.resume && !baseline) {
  try {
    prepared = JSON.parse(
      await readFile(resolve(out, "prepared.json"), "utf8"),
    );
    if (
      prepared.seed !== seed || (prepared.mode ?? "regular") !== mode ||
      prepared.codeHash !== codeHash || prepared.patchSelection ||
      !(await completeFile(snapshot))
    )
      prepared = null;
  } catch {}
}
if (!prepared) {
  prepared = { ...(await prepare()), mode, codeHash };
  await atomicWrite(
    resolve(out, "prepared.json"),
    JSON.stringify(prepared, null, 2),
  );
}
log(
  `prepared all three vertical planes, ${prepared.width} x ${prepared.height} per world`,
);
metrics.preparationMs = Date.now() - preparationStart;
const data = deserialize(await readFile(snapshot));
const gameMode = mode === "nightmare" ? "nightmare" : "normal", ngPlus = mode === "ng-plus" ? 1 : 0;
if (data.seed !== seed || data.powders !== powders || !!data.basins !== basins ||
    (data.metadata.gameMode ?? "normal") !== gameMode || data.metadata.ngPlus !== ngPlus)
  throw new Error("Prepared generation mode or seed mismatch");
// A checkpoint is usable only when its report metadata can be published for
// every requested world. This also validates --prepare-only output.
for (const world of ["left", "middle", "right"]) createBakedWorldMetadata(data.metadata, world, seed);
if (args["prepare-only"]) {
  await atomicWrite(resolve(out, "benchmark.json"), JSON.stringify({ ...metrics, seed, prepareOnly: true, elapsedMs: Date.now()-start }, null, 2));
  process.exit(0);
}
const renderId = `${mode}-${seed}-${data.version}-${codeHash}-${backend}`;
const work = resolve(out, ".work", renderId),
  cores = resolve(work, "cores"),
  publish = resolve(work, "publish");
const height = data.height, top = data.worldTop;
const worlds = bakeWorldSpans(data);
// Each world spans Heaven through Hell. That height sets the highest level for all three pages.
const max = maxLevel(Math.max(...worlds.map(world => world.width)), height);
if (args.world && !worlds.some(({ world }) => world === args.world))
  throw new Error("world must be middle, left or right");
const selected = args.world ? worlds.filter(({ world }) => world === args.world) : worlds;
for (const { world, minX, width } of selected)
  log(world + " output X [" + minX + ", " + (minX + width) + "), " + width + " x " + height);
let serial = 0;
if (!baseline && selected.length === 3) {
  const ready = await Promise.all(
    selected.map(async ({ world }) => {
      try {
        const m = JSON.parse(
          await readFile(resolve(out, world, "manifest.json"), "utf8"),
        );
        if (!m.complete || m.renderId !== renderId || m.reportInventoryVersion !== REPORT_INVENTORY_VERSION ||
            m.moonLayerVersion !== MOON_LAYER_VERSION || m.placementVersion !== BAKED_PLACEMENT_VERSION ||
            m.basinVersion !== data.basins?.version)
          return false;
        if (world === "middle" &&
            (m.skyOverviewVersion !== skyOverviewVersion || !await completeFile(resolve(out, world, bakedSkyOverviewName(seed, m.skyStartedAt))))) return false;
        if (dailyMasks) await readBakedWorldLiquidMask(out, world, seed, renderId, m.liquidMask);
        return true;
      } catch {
        return false;
      }
    }),
  );
  if (ready.every(Boolean)) {
    for (const { world } of selected) await readBakedWorldMetadata(out, world, seed);
    let verified = 0;
    for (const { world, width } of selected) {
      const dir = resolve(out, world), manifestPath = resolve(dir, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
      if (manifest.tileIndex?.version !== 1 || manifest.tileIndex.generatedAt !== manifest.generatedAt ||
        !/^[a-f0-9]{64}$/.test(manifest.tileIndex.sha256) || !await completeFile(resolve(dir, "tile-hashes-" + manifest.tileIndex.sha256 + ".bin"))) {
        const { tileIndex, tileCount } = await writeBakedTileIndex(dir, width, height, manifest.generatedAt);
        if (tileCount !== manifest.tileCount) throw Error("Incorrect tile count: " + world);
        await atomicWrite(manifestPath, JSON.stringify({ ...manifest, tileIndex }));
        verified += tileCount;
        continue;
      }
      for (let level = 0; level <= max; level++) {
        const size = levelSize(width, height, max, level);
        for (let y = 0; y < Math.ceil(size.height / TILE); y++)
          for (let x = 0; x < Math.ceil(size.width / TILE); x++) {
            if (
              !(await completeFile(
                resolve(
                  out,
                  world,
                  "map_files",
                  String(level),
                  `${x}_${y}.webp`,
                ),
              ))
            )
              throw new Error(
                `Completed bake lost a tile: ${world}/${level}/${x}/${y}`,
              );
            verified++;
          }
      }
    }
    log(
      `already complete: ${verified} verified cached tiles, no generation or rendering`,
    );
    process.exit(0);
  }
}
class Pool {
  constructor(role, jobs = limit) {
    this.role = role;
    this.workers = [];
    this.waiting = [];
    this.done = 0;
    this.total = 0;
    this.size = role === "render" && backend === "gpu" ? 1 : Math.min(limit, jobs);
  }
  async start() {
    await Promise.all(
      Array.from(
        { length: this.size },
        () =>
          new Promise((resolveReady, reject) => {
            const worker = new Worker(workerFile, {
              workerData: { role: this.role, root, bundle, entry, snapshot, backend, calendarTime },
              stdout: true,
              stderr: true,
            });
            const state = { worker, logs: "", task: null, ready: false };
            this.workers.push(state);
            for (const stream of [worker.stdout, worker.stderr])
              stream.on("data", (chunk) => {
                state.logs = (state.logs + chunk).slice(-10000);
              });
            const fail = (error) => {
              const e = new Error(`${error}\n${state.logs}`);
              state.task?.reject(e);
              reject(e);
              this.error = e;
              for (const t of this.waiting.splice(0)) t.reject(e);
            };
            worker.on("error", fail);
            worker.on("exit", (code) => {
              if (!this.closing) fail(`Native worker exited (${code})`);
            });
            worker.on("message", (m) => {
              if (m.type === "ready") {
                state.ready = true;
                if (m.gpu) metrics.gpu = m.gpu;
                resolveReady();
                this.pump();
              } else if (m.type === "error") fail(m.error);
              else if (m.type === "done") {
                if (m.renderStats) metrics.gpuStages = m.renderStats;
                state.task?.resolve();
                state.task = null;
                this.done++;
                if (this.done % 100 === 0 || this.done === this.total)
                  log(`${this.phase}: ${this.done}/${this.total}`);
                this.pump();
              }
            });
          }),
      ),
    );
  }
  pump() {
    if (this.error) return;
    for (const state of this.workers) {
      if (state.ready && !state.task && this.waiting.length) {
        state.task = this.waiting.shift();
        state.worker.postMessage(state.task.job);
      }
    }
  }
  async run(phase, jobs) {
    this.phase = phase;
    this.done = 0;
    this.total = jobs.length;
    log(`${phase}: ${jobs.length} jobs, ${this.size} ${this.role === "render" ? backend.toUpperCase() : "CPU"} workers`);
    const phaseStart = Date.now();
    await Promise.all(
      jobs.map(
        (job) =>
          new Promise((resolve, reject) => {
            this.waiting.push({ job, resolve, reject });
            this.pump();
          }),
      ),
    );
    metrics.phases.push({ name: phase, jobs: jobs.length, workers: this.size, elapsedMs: Date.now() - phaseStart });
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    // Dispose on the worker's owning thread, then allow native-addon cleanup
    // to finish normally. Forced termination is only the bounded failure path.
    await Promise.all(this.workers.map(({ worker }) => worker.threadId === -1 ? Promise.resolve() : new Promise((done) => {
      let settled = false;
      const finish = () => { if (!settled) { settled = true; clearTimeout(timer); done(); } };
      const timer = setTimeout(() => { worker.terminate().then(finish, finish); }, 5000);
      worker.once("exit", finish);
      try { worker.postMessage({ kind: "shutdown" }); } catch { worker.terminate().then(finish, finish); }
    })));
  }
}
async function pending(jobs) {
  const result = [];
  // Mask validation reads bytes as well as checking existence. Bound concurrent
  // readers instead of opening every leaf checkpoint in the world at once.
  for (let start = 0; start < jobs.length; start += 32) {
    const checks = await Promise.all(jobs.slice(start, start + 32).map(async job =>
      await completeFile(job.path) && (!job.liquidMask || await completeLiquidMaskCheckpoint(job)) ? null : job));
    result.push(...checks.filter(Boolean));
  }
  return result;
}
if (baseline) {
  const { checkPatchBaseline, patchWorldPyramid } = await import("./terrain-patch.mjs");
  const base = await checkPatchBaseline(baseline, data, worlds);
  const selection = prepared.patchSelection;
  const scratch = await mkdtemp(resolve(out, ".patch-"));
  const patchCores = resolve(scratch, "cores"), delta = resolve(scratch, "delta");
  const jobs = selection.flatMap(({ world, pw, width, minX, leaves }) => leaves.map(([tx, ty]) => ({
    kind: "render", id: serial++, world, pw, level: max, tx, ty, x: minX + tx * TILE, y: top + ty * TILE,
    ...coreShape(width, height, tx, ty), path: corePath(patchCores, world, max, tx, ty),
  })));
  const renderPool = new Pool("render", jobs.length);
  try {
    await renderPool.start();
    await renderPool.run("selected full-resolution chunks", jobs);
  } finally {
    await renderPool.close();
  }
  const files = [];
  let checked = 0;
  for (const span of selection) {
    const changes = await patchWorldPyramid({ ...span, height, max, cores: patchCores, baseline, delta });
    files.push(...changes.files);
    checked += changes.checked;
  }
  files.sort((a, b) => a.path.localeCompare(b.path, "en"));
  const middle = JSON.parse(await readFile(resolve(baseline, "middle/manifest.json"), "utf8"));
  let skyOverview;
  if (Number.isSafeInteger(archivedSkyStartedAt) && (middle.skyOverviewVersion ?? 0) < skyOverviewVersion) {
    if (middle.skyStartedAt !== archivedSkyStartedAt) throw Error("Archived sky clocks disagree");
    const { bakeSkyOverview } = await import("./bake-sky-overview.mjs");
    const image = await bakeSkyOverview(seed, archivedSkyStartedAt, capture, ngPlus);
    const path = "middle/" + bakedSkyOverviewName(seed, archivedSkyStartedAt);
    await atomicWrite(resolve(delta, path), image);
    skyOverview = { version: skyOverviewVersion, startedAt: archivedSkyStartedAt, path,
      sha256: createHash("sha256").update(image).digest("hex") };
  }
  const receipt = { format: "noitamap-terrain-patch-v1", seed, mode, slot: args["patch-slot"], scope, base, codeHash,
    generatedAt: new Date().toISOString(), rendered: jobs.length, checked, files, skyOverview };
  await atomicWrite(resolve(delta, "patch.json"), JSON.stringify(receipt, null, 2));
  const target = resolve(out, "patch"), previous = resolve(scratch, "previous");
  // A retry can reuse the output directory. Only rotate a completed artifact
  // after the new receipt and all referenced WebPs are on disk.
  const hasPrevious = await stat(target).then(() => true, e => { if (e.code === "ENOENT") return false; throw e; });
  if (hasPrevious) {
    const prior = JSON.parse(await readFile(resolve(target, "patch.json"), "utf8"));
    if (prior.format !== receipt.format) throw Error("Patch output directory contains an unrecognized artifact");
    await rename(target, previous);
  }
  try { await rename(delta, target); } catch (e) {
    if (await completeFile(resolve(previous, "patch.json"))) await rename(previous, target);
    throw e;
  }
  await rm(scratch, { recursive: true, force: true });
  log(`PATCH READY: ${jobs.length} terrain chunks, ${checked} candidate tiles, ${files.length} changed WebPs`);
  process.exit(0);
}
let pool = new Pool("render");
try {
  await pool.start();
  const leafTasks = [];
  for (const { world, pw, minX, width } of selected)
    for (let ty = 0; ty < Math.ceil(height / TILE); ty++)
      for (let tx = 0; tx < Math.ceil(width / TILE); tx++) {
        const shape = coreShape(width, height, tx, ty);
        leafTasks.push({
          kind: "render",
          liquidMask: dailyMasks,
          id: serial++,
          world,
          pw,
          tx,
          ty,
          level: max,
          x: minX + tx * TILE,
          y: top + ty * TILE,
          ...shape,
          path: corePath(cores, world, max, tx, ty),
        });
      }
  await pool.run(
    "full-resolution terrain + backgrounds + decorations",
    await pending(leafTasks),
  );
  await pool.close();
  pool = new Pool("pyramid");
  await pool.start();
  for (let level = max - 1; level >= 0; level--) {
    const tasks = [];
    for (const { world, width } of selected) {
      const size = levelSize(width, height, max, level), child = levelSize(width, height, max, level + 1);
      for (let ty = 0; ty < Math.ceil(size.height / TILE); ty++)
        for (let tx = 0; tx < Math.ceil(size.width / TILE); tx++)
          tasks.push({
            kind: "parent",
            id: serial++,
            world,
            cores,
            tx,
            ty,
            level,
            ...coreShape(size.width, size.height, tx, ty),
            childWidth: child.width,
            childHeight: child.height,
            path: corePath(cores, world, level, tx, ty),
          });
    }
    await pool.run(`mip level ${level}`, await pending(tasks));
  }
  let totalFiles = 0;
  for (let level = max; level >= 0; level--) {
    const tasks = [];
    for (const { world, width } of selected) {
      const size = levelSize(width, height, max, level);
      for (let ty = 0; ty < Math.ceil(size.height / TILE); ty++)
        for (let tx = 0; tx < Math.ceil(size.width / TILE); tx++)
          tasks.push({
            kind: "overlap",
            id: serial++,
            world,
            cores,
            tx,
            ty,
            level,
            levelWidth: size.width,
            levelHeight: size.height,
            path: resolve(
              publish,
              world,
              "map_files",
              String(level),
              `${tx}_${ty}.webp`,
            ),
          });
    }
    totalFiles += tasks.length;
    await pool.run(`lossless DZI level ${level}`, await pending(tasks));
  }
  for (const { world, pw, minX, width } of selected) {
    const generatedAt = new Date().toISOString();
    const { tileCount: verified, tileIndex } = await writeBakedTileIndex(resolve(publish, world), width, height, generatedAt);
    const skyStartedAt = data.metadata.skyStartedAt;
    const includeSky = world === "middle";
    // DZI, manifest, generation JSON and pack, tile index, optional sky and mask.
    if (verified + 5 + Number(includeSky) + Number(dailyMasks) > 20000)
      throw new Error(`${world} exceeds the publication file budget`);
    const liquidMask = dailyMasks ? await writeBakedWorldLiquidMask(publish, world, seed, renderId,
      { x: minX, y: top, width, height }, leafTasks.filter(job => job.world === world)) : undefined;
    if (liquidMask) log(`${world} liquid mask: ${liquidMask.bytes} bytes`);
    if (includeSky) {
      const { bakeSkyOverview } = await import("./bake-sky-overview.mjs");
      await atomicWrite(resolve(publish, world, bakedSkyOverviewName(seed, skyStartedAt)), await bakeSkyOverview(seed, skyStartedAt, capture, ngPlus));
    }
    const descriptor = {
      Image: {
        xmlns: "http://schemas.microsoft.com/deepzoom/2008",
        Format: "webp",
        Overlap: OVERLAP,
        TileSize: TILE,
        Size: { Width: width, Height: height },
        TopLeft: { X: minX, Y: top },
      },
    };
    const manifest = {
      seed,
      gameMode,
      ngPlus,
      world,
      renderId,
      baked: true,
      terrainVersion: data.version,
      placementVersion: BAKED_PLACEMENT_VERSION,
      renderBackend: backend,
      ...(powders && { powderVersion: 1 }),
      ...(data.basins && { basinVersion: data.basins.version }),
      liquidMask,
      reportInventoryVersion: REPORT_INVENTORY_VERSION,
      moonLayerVersion: MOON_LAYER_VERSION,
      skyStartedAt,
      ...(includeSky && { skyOverviewVersion }),
      templeCrystalVersion: data.metadata.templeCrystalVersion,
      physicsSpritesVersion: data.metadata.physicsSpritesVersion,
      complete: true,
      tileCount: verified,
      generatedAt,
      tileIndex,
      regions: [
        { pw, dzi: "map.dzi", minX, minY: top, fullW: width, fullH: height },
      ],
    };
    await atomicWrite(
      resolve(publish, world, "map.dzi"),
      JSON.stringify(descriptor),
    );
    const metadata = await writeBakedWorldMetadata(publish, world,
      { ...data.metadata, renderId, generatedAt, placementVersion: BAKED_PLACEMENT_VERSION }, seed);
    const generationPack = await writeGenerationPack(resolve(publish, world), metadata);
    await atomicWrite(
      resolve(publish, world, "manifest.json"),
      JSON.stringify({ ...manifest, generationPack }),
    );
  }
  // No deployable files are replaced until ALL requested tile trees validate.
  for (const { world } of selected) {
    const target = resolve(out, world);
    await rm(target, { recursive: true, force: true });
    await rename(resolve(publish, world), target);
  }
  if (selected.length === 3)
    await atomicWrite(resolve(out, "seed.txt"), String(seed) + "\n");
  await atomicWrite(resolve(out, "benchmark.json"), JSON.stringify({
    ...metrics, seed, renderId, terrainVersion: data.version, codeHash,
    complete: selected.length === 3, tileCount: totalFiles, elapsedMs: Date.now() - start,
  }, null, 2));
  log(
    `COMPLETE: ${selected.length} worlds, all vertical planes, ${totalFiles} lossless DZI tiles; seed ${seed}`,
  );
} finally {
  await pool.close();
}
