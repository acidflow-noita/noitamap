import { afterEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";
import { readFile } from "node:fs/promises";
import { decodePngToRgba } from "../src/telescope/png-decode";
import { clearTelescopeAssetCache, readTelescopeAsset } from "../src/telescope/telescope-assets";
import { normalizeTelescopePath } from "../src/telescope/telescope-asset-paths";
const archives = vi.hoisted(() => new Map<string, any>());
vi.mock("../src/data-archive", () => ({
  getZip: async (name: string) => archives.get(name),
  getDataZip: async () => archives.get("main"),
}));
vi.mock("../src/renderer_settings", () => ({
  useRenderPerfGeneration: () => true,
}));
vi.mock("virtual:noitamap-telescope-asset-identity", () => ({ provenance: "test-assets-v1" }));
import { getFromZipFirst } from "../src/telescope/zip-extraction-shim";
import { fetchWorldAsset, prefetchMaterialAtlas } from "../src/worldgen/terrain-assets";

afterEach(() => {
  archives.clear();
  clearTelescopeAssetCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const repairedPaths = [
  [
    "snowcave/altar_snowcave_capsule.png",
    "pixel_scenes",
    "temple/altar_snowcave_capsule.png",
  ],
  [
    "snowcastle/altar_snowcastle_capsule.png",
    "pixel_scenes",
    "temple/altar_snowcastle_capsule.png",
  ],
  [
    "vault/altar_vault_capsule.png",
    "pixel_scenes",
    "temple/altar_vault_capsule.png",
  ],
  [
    "snowcave/acidtank_visual.png",
    "main",
    "data/biome_impl/acidtank_visual.png",
  ],
  [
    "snowcave/acidtank_2_visual.png",
    "main",
    "data/biome_impl/acidtank_2_visual.png",
  ],
  ["general/scale.png", "pixel_scenes", "overworld/scale.png"],
  ["general/scale_old.png", "pixel_scenes", "overworld/scale_old.png"],
  ["spliced/watercave.png", "pixel_scenes", "spliced/watercave.png"],
] as const;
let realArchives: Promise<Map<string, JSZip>> | undefined;
const loadRealArchives = () =>
  (realArchives ??= Promise.all(
    ["main", "pixel_scenes", "wang_tiles"].map(
      async (key) =>
        [
          key,
          await JSZip.loadAsync(
            await readFile(
              new URL(
                `../public/${key === "main" ? "data" : key}.zip`,
                import.meta.url,
              ),
            ),
          ),
        ] as const,
    ),
  ).then((entries) => new Map(entries)));

describe("repaired asset paths use real authored pixels", () => {
  it("resolves all configured scene backgrounds from their authored archives", async () => {
    for (const [key, zip] of await loadRealArchives()) archives.set(key, zip);
    const { SCENE_BACKGROUNDS, SCENE_BACKGROUNDS_BY_BIOME } =
      await import("../lib/noita-telescope-vm/js/pixel_scene_backgrounds.js");
    const paths = new Set<string>([
      ...Object.values(SCENE_BACKGROUNDS),
      ...Object.values(SCENE_BACKGROUNDS_BY_BIOME).flatMap(entries => Object.values(entries)),
    ]);
    expect(paths.has("data/pixel_scenes/spliced/moon_background.png")).toBe(true);
    expect(paths.has("data/pixel_scenes/spliced/moon_dark_background.png")).toBe(true);
    for (const path of paths) {
      const spliced = path.startsWith("data/pixel_scenes/");
      const archive = archives.get(spliced ? "pixel_scenes" : "main");
      const canonical = spliced ? path.slice("data/pixel_scenes/".length)
        : path.replace(/^data\/backgrounds\//, "data/");
      const expected = await archive.file(canonical).async("uint8array");
      const file = await readTelescopeAsset(path);
      expect(file, path).not.toBeNull();
      const bytes = await file!.arrayBuffer();
      // Comparing typed arrays recursively can spend most of this archive test
      // enumerating numeric keys. Compare every compressed byte in one pass.
      expect(Buffer.from(bytes).equals(expected), path).toBe(true);
      const image = decodePngToRgba(bytes);
      expect(image.width * image.height, path).toBeGreaterThan(1);
    }
  });

  it("preserves the spliced directory when falling back to the main archive", async () => {
    const main = (await loadRealArchives()).get("main")!;
    archives.set("main", main);
    const bytes = await (
      await getFromZipFirst("../data/pixel_scenes/spliced/watercave.png")
    ).arrayBuffer();
    expect(new Uint8Array(bytes)).toEqual(
      await main
        .file("data/biome_impl/spliced/watercave.png")!
        .async("uint8array"),
    );
    const image = decodePngToRgba(bytes);
    expect([image.width, image.height]).toEqual([512, 1139]);
  });

  it("does not substitute an unrelated basename if a spliced scene is unavailable", async () => {
    archives.set(
      "main",
      new JSZip().file("data/biome_impl/watercave.png", new Uint8Array([1])),
    );
    await expect(
      getFromZipFirst("../data/pixel_scenes/spliced/watercave.png"),
    ).rejects.toThrow("Missing telescope PNG");
  });

  it("loads every configured spliced scene from prepared pixels, including the complete watercave", async () => {
    for (const [key, zip] of await loadRealArchives()) archives.set(key, zip);
    const { SPLICED_SCENES } =
      await import("../lib/noita-telescope-vm/js/pixel_scene_config.js");
    const metadata = JSON.parse(
      await readFile(
        new URL(
          "../lib/noita-telescope-vm/data/pixel_scene_meta.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ).scenes;
    for (const { name } of SPLICED_SCENES.extras) {
      const path = `spliced/${name}.png`;
      const expected = await archives
        .get("pixel_scenes")
        .file(path)
        .async("uint8array");
      const bytes = await (
        await getFromZipFirst(`../data/pixel_scenes/${path}`)
      ).arrayBuffer();
      expect(Buffer.from(bytes).equals(expected), path).toBe(true);
      const image = decodePngToRgba(bytes),
        record = metadata[`general/${name}`];
      expect([image.width, image.height], path).toEqual([
        record.width,
        record.height,
      ]);
      if (name === "watercave")
        expect([image.width, image.height]).toEqual([512, 1139]);
    }
  });
  it.each(repairedPaths)(
    "resolves %s to its canonical archive entry",
    async (path, archive, canonical) => {
      for (const [key, zip] of await loadRealArchives()) archives.set(key, zip);
      const expected = await archives
        .get(archive)
        .file(canonical)
        .async("uint8array");
      const blob = await getFromZipFirst(
        `../data/pixel_scenes/${path}?v=123#ignored`,
      );
      const bytes = await blob.arrayBuffer();
      expect(new Uint8Array(bytes)).toEqual(expected);
      const image = decodePngToRgba(bytes);
      expect(image.width * image.height).toBeGreaterThan(1);
    },
  );

  it.each([
    "biome_maps/biome_map_nightmare.png",
    "pixel_scenes/general/cauldron.png",
    "pixel_scenes/general/cauldron_fg.png",
  ])(
    "loads the bundled %s without recursive interception or blank fallback",
    async (path) => {
      const original = vi.fn(
        async (url: string) => new Response(await readFile(new URL(url))),
      );
      vi.stubGlobal("fetch", original);
      const [direct, viaFetch] = await Promise.all([
        getFromZipFirst(`./data/${path}`),
        fetchWorldAsset(`./data/${path}`),
      ]);
      const bytes = await direct.arrayBuffer();
      expect(new Uint8Array(await viaFetch.arrayBuffer())).toEqual(
        new Uint8Array(bytes),
      );
      expect(decodePngToRgba(bytes).width).toBeGreaterThan(1);
      expect(original).toHaveBeenCalledTimes(1);
      // These are explicitly shared between the two pinned forks, not a guess
      // that their authored assets are interchangeable.
      expect(
        await readFile(
          new URL(`../lib/noita-telescope/data/${path}`, import.meta.url),
        ),
      ).toEqual(
        await readFile(
          new URL(`../lib/noita-telescope-vm/data/${path}`, import.meta.url),
        ),
      );
    },
  );

  it("normalizes URL queries and escaped file names, not arbitrary query text", () => {
    expect(
      normalizeTelescopePath(
        "https://example.test/data/pixel_scenes/general/%73cale.png?v=1#x",
      ),
    ).toBe("data/pixel_scenes/general/scale.png");
    expect(
      normalizeTelescopePath("https://example.test/?path=data/missing.png"),
    ).toBeNull();
  });
});

describe("asset extraction and failure handling", () => {
  it("coalesces simultaneous reads and keeps only one successful extraction", async () => {
    const zip = new JSZip().file("data/test.png", new Uint8Array([1, 2, 3]));
    archives.set("main", zip);
    const extract = vi.spyOn(zip.file("data/test.png")!, "async");
    const blobs = await Promise.all(
      Array.from({ length: 10 }, () => getFromZipFirst("./data/test.png")),
    );
    expect(extract).toHaveBeenCalledTimes(1);
    expect(new Set(blobs).size).toBe(1);
    await getFromZipFirst("./data/test.png");
    expect(extract).toHaveBeenCalledTimes(1);
  });

  it("does not cache a missing PNG as a successful transparent pixel", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    await expect(getFromZipFirst("./data/missing.png")).rejects.toThrow(
      "Missing telescope PNG",
    );
    expect(fetch).not.toHaveBeenCalled();
    archives.set(
      "main",
      new JSZip().file("data/missing.png", new Uint8Array([1])),
    );
    expect((await getFromZipFirst("./data/missing.png")).size).toBe(1);
  });

  it("surfaces failed asset reads and permits retry without caching a blank image", async () => {
    const zip = new JSZip().file("data/test.png", new Uint8Array([1]));
    archives.set("main", zip);
    const extract = vi
      .spyOn(zip.file("data/test.png")!, "async")
      .mockRejectedValueOnce(new Error("corrupt compressed data"));
    const remove = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("caches", { delete: remove });
    await expect(getFromZipFirst("./data/test.png")).rejects.toThrow(
      "Cannot read data/test.png from main assets",
    );
    expect(remove).not.toHaveBeenCalled();
    expect((await getFromZipFirst("./data/test.png")).size).toBe(1);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("bounds retained PNG entries and evicts old extractions", async () => {
    const zip = new JSZip();
    for (let i = 0; i < 65; i++) zip.file(`data/${i}.png`, new Uint8Array([i]));
    archives.set("main", zip);
    const extract = vi.spyOn(zip.file("data/0.png")!, "async");
    for (let i = 0; i < 65; i++) await getFromZipFirst(`./data/${i}.png`);
    await getFromZipFirst("./data/0.png");
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("keeps HEAD and abort local without changing fetch", async () => {
    archives.set(
      "main",
      new JSZip().file("data/test.png", new Uint8Array([1, 2])),
    );
    const original = vi.fn();
    vi.stubGlobal("window", { fetch: original });
    vi.stubGlobal("fetch", original);
    const head = await fetchWorldAsset("./data/test.png", { method: "HEAD" });
    expect(await head.text()).toBe("");
    expect(head.headers.get("Content-Length")).toBe("2");
    await expect(
      fetchWorldAsset("./data/test.png", { signal: AbortSignal.abort() }),
    ).rejects.toThrow();
    expect(original).not.toHaveBeenCalled();
    expect(window.fetch).toBe(original);
  });

  it("never falls back to network for untrusted or missing paths", async () => {
    const download = vi.fn();
    vi.stubGlobal("fetch", download);
    for (const path of ["https://example.invalid/data/material_atlas.bin", "//x/data/test.png",
      "./data/../test.png", "./data/a/./test.png", "data/%2e%2e/test.png", "data/a//b"]) {
      await expect(fetchWorldAsset(path)).rejects.toThrow("Invalid world asset");
    }
    await expect(fetchWorldAsset("./data/test.png", { method: "POST" })).rejects.toThrow("Read-only");
    expect((await fetchWorldAsset("./data/unknown.png")).status).toBe(404);
    expect(download).not.toHaveBeenCalled();
  });

  it("shares the packaged scene atlas across approximate and full-pixel rendering", async () => {
    const original = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(new Uint8Array([4, 0, 255])));
    vi.stubGlobal("window", { fetch: original });
    vi.stubGlobal("fetch", original);
    const one = await fetchWorldAsset("../data/material_atlas.bin");
    const two = await fetchWorldAsset("./data/material_atlas.bin");
    expect(globalThis.fetch).toBe(original);
    expect(new Uint8Array(await one.arrayBuffer())).toEqual(new Uint8Array([4, 0, 255]));
    expect(new Uint8Array(await two.arrayBuffer())).toEqual(new Uint8Array([4, 0, 255]));
    expect(original).toHaveBeenCalledOnce();
    expect(original.mock.calls[0][0]).toContain("noitamap_revision=test-assets-v1");
    expect(original.mock.calls[0][1]?.cache).toBe("force-cache");
    await prefetchMaterialAtlas();
    expect(original).toHaveBeenCalledTimes(2); // only the missing metadata
  });
});
describe("engine artwork archive paths", () => {
  for (const viaFetch of [false, true]) {
    it(`loads real scene color art instead of a 1x1 placeholder (${viaFetch ? "fetch" : "direct zip"})`, async () => {
      const zip = new JSZip();
      zip.file(
        "data/biome_impl/coalmine/coalpit01_visual.png",
        new Uint8Array([1, 2, 3]),
      );
      zip.file(
        "data/biome_impl/wand_altar_visual.png",
        new Uint8Array([4, 5, 6]),
      );
      zip.file(
        "data/weather_gfx/background_the_end.png",
        new Uint8Array([7, 8, 9]),
      );
      archives.set("main", zip);
      const fetchOriginal = vi.fn(() => {
        throw new Error("Unexpected network fallback");
      });
      vi.stubGlobal("window", { fetch: fetchOriginal });
      vi.stubGlobal("fetch", fetchOriginal);
      const read = async (path: string) =>
        new Uint8Array(
          await (
            await (viaFetch ? fetchWorldAsset(path) : getFromZipFirst(path))
          ).arrayBuffer(),
        );
      expect(
        await read("../data/pixel_scenes/coalmine/coalpit01_visual.png"),
      ).toEqual(new Uint8Array([1, 2, 3]));
      expect(
        await read("../data/pixel_scenes/general/wand_altar_visual.png"),
      ).toEqual(new Uint8Array([4, 5, 6]));
      expect(
        await read("../data/backgrounds/weather_gfx/background_the_end.png"),
      ).toEqual(new Uint8Array([7, 8, 9]));
      expect(fetchOriginal).not.toHaveBeenCalled();
    });
  }
  it.each(["coalmine/coalpit01", "general/wand_altar", "spliced/watercave"])(
    "keeps prepared %s material pixels ahead of differently prepared main-archive copies",
    async (path) => {
      const main = new JSZip(),
        scenes = new JSZip();
      main.file(`data/biome_impl/${path}.png`, new Uint8Array([1]));
      main.file(
        `data/biome_impl/${path.split("/").at(-1)}.png`,
        new Uint8Array([1]),
      );
      main.file(`data/pixel_scenes/${path}.png`, new Uint8Array([1]));
      scenes.file(`${path}.png`, new Uint8Array([2]));
      archives.set("main", main);
      archives.set("pixel_scenes", scenes);
      expect(
        new Uint8Array(
          await (
            await getFromZipFirst(`../data/pixel_scenes/${path}.png`)
          ).arrayBuffer(),
        ),
      ).toEqual(new Uint8Array([2]));
    },
  );
});
