import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build } from "vite";
import { Worker } from "node:worker_threads";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const bootstrap = resolve(root, "tests/helpers/telescope-worker-runtime.mjs");
let directory: string;
let output: string;
let fixtureOutput: string;
let workerEntry: string;
let fixtureEntry: string;
const fixtures = new Map<string, any>();

function execute(
  workerData: Record<string, unknown>,
  input?: unknown,
): Promise<any> {
  return new Promise((resolveResult, reject) => {
    const worker = new Worker(bootstrap, {
      workerData: { root, ...workerData },
      stdout: true,
      stderr: true,
    });
    let logs = "";
    let settled = false;
    const stop = (error?: Error, result?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      if (error) reject(new Error(`${error.message}\n${logs.slice(-16000)}`));
      else resolveResult(result);
    };
    worker.stdout.on("data", (data) => {
      logs += data.toString();
    });
    worker.stderr.on("data", (data) => {
      logs += data.toString();
    });
    const timer = setTimeout(
      () => stop(new Error("Real Telescope worker timed out")),
      60000,
    );
    worker.on("error", (error) =>
      stop(error instanceof Error ? error : new Error(String(error))),
    );
    worker.on("exit", (code) => {
      if (!settled) stop(new Error(`Worker exited early (${code})`));
    });
    worker.on("message", (message) => {
      if (message.type === "ready") worker.postMessage(input);
      else if (message.type === "fatal") stop(new Error(message.error));
      else if (message.type === "result" && !message.data.success) {
        stop(
          new Error(
            `${message.data.phase}: ${message.data.error}\n${message.data.stack ?? ""}`,
          ),
        );
      } else stop(undefined, message);
    });
  });
}

beforeAll(async () => {
  directory = await mkdtemp(resolve(tmpdir(), "noitamap-worker-test-"));
  output = resolve(directory, "app");
  fixtureOutput = resolve(directory, "fixtures");
  // Build the actual app worker using the deployment aliases and worker plugin.
  // Do NOT mock modules or polyfill Image; those would hide the reported crash.
  const application: any = await build({
    configFile: resolve(root, "vite.config.ts"),
    logLevel: "error",
    build: { outDir: output },
  });
  const emittedWorker = application.output.find((file: any) => /(?:^|\/)pw-worker-.*\.js$/.test(file.fileName));
  expect(emittedWorker, 'the production build must emit its PW worker').toBeDefined();
  workerEntry = resolve(output, emittedWorker.fileName);
  const fixture = resolve(root, "tests/helpers/generate-worker-fixture.ts");
  await build({
    configFile: resolve(root, "vite.config.ts"),
    logLevel: "error",
    publicDir: false,
    build: {
      outDir: fixtureOutput,
      minify: false,
      rollupOptions: {
        input: fixture,
        preserveEntrySignatures: "strict",
        output: { entryFileNames: "fixture.js", manualChunks: () => undefined },
      },
    },
  });
  fixtureEntry = resolve(fixtureOutput, "fixture.js");
}, 120000);

afterAll(async () => {
  fixtures.clear();
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe.sequential(
  "production PW worker with real seed generation and native rasterization (no browser)",
  () => {
    it("returns the original worker stack and generation phase on failure", async () => {
      await expect(
        execute(
          { entry: workerEntry, output },
          {
            fullPixels: true,
            seed: 1,
            pw: 1,
            ngPlus: 0,
            gameMode: "normal",
            perks: {},
            unlocks: null,
            dailySeed: false,
            skipCosmeticScenes: false,
          },
        ),
      ).rejects.toThrow(/scanning main-plane spawns[\s\S]*TypeError/);
    }, 60000);
    it.each([false, true])("keeps Snowy Chasm altars without inventing pickups (full=%s)", async fullPixels => {
      // Dec 13 game capture. The parent altar is in Fungicave or Robobase,
      // but Noita dispatches its inner marker to winter.lua at the scene center.
      const fixture = await execute({ mode: "fixture", entry: fixtureEntry, output: fixtureOutput,
        seed: 786433191, gameMode: "nightmare", fullPixels });
      const result = await execute({ entry: workerEntry, output }, { ...fixture.data, pw: 0 });
      expect(fixture.missing).toEqual([]);
      expect(result.missing).toEqual([]);
      const { pois, pixelScenes } = result.data;
      for (const [name, x, y] of [
        ["potion_altar", -10239, 7770], ["potion_altar", -10689, 8200], ["wand_altar_vault", 7056, 4607],
      ]) expect(pixelScenes).toContainEqual(expect.objectContaining({ name, x, y }));
      for (const [x, y] of [[-10229, 7779], [-10679, 8209], [7066, 4616]])
        expect(pois.find((p: any) => p.x === x && p.y === y)).toBeUndefined();
      // Nearby in the same scan, Fungicave actually loaded a wand.
      expect(pois).toContainEqual(expect.objectContaining({ type: "wand", x: -10229, y: 8088 }));
    }, 60000);
    it.each([
      { seed: 355, ngPlus: 0, gameMode: "nightmare", pw: 0, x: 4601, y: 5317, keeps: "treasure" },
      { seed: 88487408, ngPlus: 4, gameMode: "normal", pw: 1, x: 26101, y: 11287, keeps: "music_machine" },
    ])("keeps valid Snowy Chasm POIs after a winning shop roll on $seed", async ({ seed, ngPlus, gameMode, pw, x, y, keeps }) => {
      // The game rolled 1/30 at both sites. winter.lua cannot call its
      // missing generate_shop_item helper, so neither creates a spell.
      const fixture = await execute({ mode: "fixture", entry: fixtureEntry, output: fixtureOutput,
        seed, ngPlus, gameMode, fullPixels: true });
      const result = await execute({ entry: workerEntry, output }, { ...fixture.data, pw });
      expect(result.data.pois.find((p: any) => p.item === "spell" && p.x === x && p.y === y)).toBeUndefined();
      expect(result.data.pois.some((p: any) => p.biome === "winter_caves" && p.item === keeps)).toBe(true);
    }, 60000);
    it("uses the original Crypt pixels and Pyramid callbacks in approximate rooms", async () => {
      // A single 0x00ac33 Wang marker rolls three different rooms. The
      // archived pyramid.lua and director_helpers.lua select these nine
      // entities from their original game PNGs, in scan order.
      const seed = 63343790;
      const fixture = await execute({
        mode: "fixture", entry: fixtureEntry, output: fixtureOutput, fullPixels: false, seed,
      });
      expect(fixture.missing).toEqual([]);
      for (const [pw, name, expected] of [
        [-1, "symbolroom", [
          ["skullrat", -26065.337252616882, 191.66274738311768],
          ["thunderskull", -26229.90653038025, 444.093469619751],
        ]],
        [0, "pit", [
          ["arrowtrap_right", 9595, 88], ["arrowtrap_right", 9671, 272],
          ["skullfly", 9618.03721523285, 453.0372152328491],
        ]],
        [1, "lavaroom", [
          ["arrowtrap_right", 45435, 135], ["arrowtrap_left", 45620, 147],
          ["arrowtrap_right", 45435, 191], ["arrowtrap_left", 45611, 260],
        ]],
      ] as const) {
        const left = 9575 + pw * 35840;
        // Include both raw archive input and the production scene pack.
        const result = await execute({ entry: workerEntry, output }, {
          ...fixture.data, pw, workerScenes: pw === 0 ? undefined : fixture.data.workerScenes,
        });
        expect(result.missing).toEqual([]);
        const rooms = result.data.pixelScenes.filter((s: any) => s?.biome === "pyramid");
        expect(rooms).toContainEqual(expect.objectContaining({ key: "pyramid/" + name, x: left, y: 27 }));
        if (pw === 0) {
          expect(rooms).toContainEqual(expect.objectContaining({ key: "pyramid/stairs_right", x: 10151, y: -933 }));
          expect(rooms).toContainEqual(expect.objectContaining({ key: "pyramid/stairs_left", x: 10610, y: -343 }));
        }
        const entities = result.data.pois.filter((p: any) =>
          p.biome === "pyramid" && p.type === "enemies" && p.x >= left && p.x < left + 220 && p.y >= 27 && p.y < 467)
          .flatMap((p: any) => p.items.map((item: any) => [item.entity, item.x, item.y]));
        expect(entities).toEqual(expected);
      }
    }, 120000);
    for (const fullPixels of [false, true])
      for (const seed of [1, 42])
        for (const pw of [-1, 1]) {
          it(`${fullPixels ? "full-pixel" : "standard"}, seed ${seed}, PW ${pw}`, async () => {
            const key = `${fullPixels}/${seed}`;
            if (!fixtures.has(key)) {
              const generated = await execute({
                mode: "fixture",
                entry: fixtureEntry,
                output: fixtureOutput,
                fullPixels,
                seed,
              });
              expect(
                generated.missing,
                "fixture requests must resolve to shipped assets",
              ).toEqual([]);
              expect(generated.data.biomeData.pixels).toHaveLength(70 * 48);
              fixtures.set(key, generated.data);
            }
            const result = await execute(
              { entry: workerEntry, output },
              { ...fixtures.get(key), pw },
            );
            // The optimization must preserve every generated POI and scene,
            // not just finish faster or retain the same totals.
            if (seed === 42 && pw === 1) {
              const reference = await execute(
                { entry: workerEntry, output },
                { ...fixtures.get(key), pw, workerScenes: undefined },
              );
              expect(result.data.pois).toEqual(reference.data.pois);
              expect(result.data.pixelScenes).toEqual(reference.data.pixelScenes);
            }
            expect(result.imageGlobal).toBe("undefined");
            expect(
              result.missing,
              "worker requests must resolve to shipped assets",
            ).toEqual([]);
            expect(result.data.success).toBe(true);
            expect(result.data.pw).toBe(pw);
            expect(result.data.pois.length).toBeGreaterThan(100);
            const located = result.data.pois.filter(
              (poi: any) => "x" in poi && "y" in poi,
            );
            expect(located.length).toBeGreaterThan(100);
            expect(
              located.every(
                (poi: any) => Number.isFinite(poi.x) && Number.isFinite(poi.y),
              ),
            ).toBe(true);
            expect(result.data.pixelScenes.length).toBeGreaterThan(20);
            expect(
              result.data.pois.some(
                (poi: any) => poi.item === "wand" || poi.type === "wand",
              ),
            ).toBe(true);
            expect(
              result.data.pixelScenes.every(
                (scene: any) => !scene || !("imgElement" in scene),
              ),
            ).toBe(true);
            expect(
              result.requests.some((url: string) =>
                url.includes("eye_message"),
              ),
            ).toBe(false);
            console.log(
              `[Worker verification] ${key}, PW ${pw}: ${result.data.pois.length} POIs, ${result.data.pixelScenes.length} scenes`,
            );
          }, 120000);
        }
  },
);
