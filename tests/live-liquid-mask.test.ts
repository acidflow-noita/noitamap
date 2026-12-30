import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import JSZip from "jszip";
const mocks = vi.hoisted(() => ({ clipping: vi.fn(), materials: vi.fn(), liquidIds: vi.fn() }));
vi.mock("../src/telescope/instant-terrain-backend", () => ({
  canSettleMaterials: () => true,
  getInstantLiquidClipping: mocks.clipping, resolveInstantLiquidMaterials: mocks.materials,
}));
vi.mock("../src/telescope/liquid-surfaces", () => ({ loadLiquidMaterialIds: mocks.liquidIds }));
vi.mock("noita-telescope-full-pixels/engine_resolve/engine_data.js", async () => import("../lib/noita-telescope-vm/js/engine_resolve/engine_data.js"));
vi.mock("noita-telescope-full-pixels/engine_resolve/band_select.js", async () => import("../lib/noita-telescope-vm/js/engine_resolve/band_select.js"));
vi.mock("noita-telescope-full-pixels/generator_config.js", async () => import("../lib/noita-telescope-vm/js/generator_config.js"));

import { createLiveLiquidSource } from "../src/liquids/live-source";
import { basinPlacements } from "../src/liquids/basin-placements";
import { FIXED_BOUNDARY, STATIC_AIR } from "../src/liquids/simulation/boundary";
import { liquidMaterialIds } from "../src/liquids/materials";
import { MATERIAL_NAMES_BY_ID, WANG_COLOR_TO_ID } from "../lib/noita-telescope-vm/js/engine_resolve/engine_data.js";
import { createPlaneOwnership, WORLD_HEIGHT, WORLD_TOP } from "../src/telescope/terrain-policy";
import { decodePngToRgba } from "../src/telescope/png-decode";
import { staticSceneBits } from "../src/telescope/static-terrain-mask";
import { GENERATOR_CONFIG } from "../lib/noita-telescope-vm/js/generator_config.js";
import { labFloors, activeLabFloors, LAB_FLOOR_ROWS } from "../src/liquids/lab-floor";
const material = (name: string) => MATERIAL_NAMES_BY_ID.indexOf(name);
const water = material("water"), lava = material("lava"), blood = material("blood"), rock = material("rock_static_wet");
const B = 256, bounds = { x: -1024, y: WORLD_TOP, width: B, height: B };
let clip: any;
function bytes(fill: number, values: Record<number, number> = {}) {
  const out = new Uint8Array(B * B * 4);
  for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
    const id = values[y * B + x] ?? fill, at = ((B - y - 1) * B + x) * 4, code = id + 1;
    out[at] = code & 255; out[at + 1] = code >>> 8;
    // Display alpha is deliberately irrelevant to this ID-only readback.
  }
  return out;
}
function sceneBytes(ids: (number | null)[]) {
  return new Uint8Array(ids.flatMap(id => {
    if (id === null) return [0, 0, 0, 0];
    const rgb = id === 0 ? 66 : WANG_COLOR_TO_ID.find((entry: number[]) => entry[1] === id)![0];
    return [(rgb >>> 16) & 255, (rgb >>> 8) & 255, rgb & 255, 255];
  }));
}
const scene = (key: string, x: number, y: number, width: number) => ({ key, name: key, x, y, width, height: 1 });
const signal = () => new AbortController().signal;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => resolve = done);
  return { promise, resolve };
}
beforeAll(async () => {
  const zip = await JSZip.loadAsync(await readFile(new URL("../public/data.zip", import.meta.url)));
  const ids = liquidMaterialIds(await zip.file("data/materials.xml")!.async("string"), MATERIAL_NAMES_BY_ID);
  mocks.liquidIds.mockResolvedValue(ids);
});
beforeEach(() => {
  mocks.clipping.mockReset(); mocks.materials.mockReset();
  clip = { center: 2, owners: [-1, 0, 1].map(() => ({ width: 4, owners: new Int16Array(4 * 48) })), masks: [] };
  mocks.clipping.mockImplementation(async () => clip);
  mocks.materials.mockImplementation(async () => [bytes(0)]);
});

describe("live liquid occupancy from real scene material grids", () => {
  it("flips raw GL rows, decodes both material bytes, and recognizes lava and blood independent of alpha", async () => {
    const high = material("void_liquid");
    expect(high).toBeGreaterThan(255);
    mocks.materials.mockResolvedValue([bytes(0, { 0: lava, 1: rock, 2: blood, 3: -1, 4: high, [B * (B - 1)]: water })]);
    const source = await createLiveLiquidSource({ seed: 55, scenes: [], loadScene: async () => null });
    const mask = new Uint8Array(B * B);
    expect(await source!.paint(bounds, mask, signal())).toBe(true);
    expect([...mask.slice(0, 5)]).toEqual([255, 0, 255, 0, 255]);
    expect(mask[B * (B - 1)]).toBe(255);
    expect(mask.reduce((sum, p) => sum + (p ? 1 : 0), 0)).toBe(4);
    expect(mocks.materials).toHaveBeenCalledWith(55, [{ x0: bounds.x, y0: bounds.y, w: B, h: B }], 0, expect.any(AbortSignal));
  });

  it("clips authored scenes in world coordinates, honoring FORCE AIR, opaque solids and later overrides", async () => {
    mocks.materials.mockResolvedValue([bytes(water)]);
    const sources: Record<string, any> = {
      "general/base": { width: 6, height: 1, imgElement: sceneBytes([rock, rock, 0, rock, lava, null]) },
      "general/later": { width: 2, height: 1, imgElement: new Uint8ClampedArray(sceneBytes([blood, 0])) },
    };
    const loadScene = vi.fn(async (key: string) => sources[key]);
    const source = await createLiveLiquidSource({ seed: 55, scenes: [
      scene("general/base", bounds.x - 2, bounds.y, 6),
      scene("general/later", bounds.x + 1, bounds.y, 2),
      scene("static_tile/captured", bounds.x, bounds.y, 5),
    ], loadScene });
    const mask = new Uint8Array(B * B);
    await source!.paint(bounds, mask, signal());
    expect([...mask.slice(0, 5)]).toEqual([0, 255, 0, 255, 255]);
    expect(loadScene.mock.calls.map(call => call[0])).toEqual(["general/base", "general/later"]);
  });

  it("preserves captured static bits and air reservations from GPU writes, then lets renderable scene materials paint", async () => {
    clip.masks = [{ ...bounds, width: 4, height: 1, bits: new Uint8Array([5]), airBits: new Uint8Array([2]) }];
    mocks.materials.mockResolvedValue([bytes(0)]);
    const source = await createLiveLiquidSource({ seed: 55,
      scenes: [scene("general/rendered", bounds.x + 2, bounds.y, 2)],
      loadScene: async () => ({ width: 2, height: 1, imgElement: sceneBytes([lava, 0]) }) });
    const mask = new Uint8Array(B * B); mask[0] = 255; mask[3] = 255;
    await source!.paint(bounds, mask, signal());
    expect([...mask.slice(0, 4)]).toEqual([255, 0, 255, 0]);
  });

  it("allows only confirmed roof solids to support powder outside a captured room", async () => {
    const roof = scene("temple/altar_top", bounds.x, bounds.y, 5);
    clip.masks = [{ ...roof, bits: Uint8Array.of(31), airBits: Uint8Array.of(2) },
      { ...roof, x: bounds.x + 4, width: 1, bits: Uint8Array.of(1) }];
    const brick = material("templebrick_static");
    const source = await createLiveLiquidSource({ seed: 55, scenes: [], captured: [roof], preview: async () => true,
      loadScene: async () => ({ ...roof, imgElement: sceneBytes([brick, brick, water, null, brick]) }) });
    const cells = new Uint16Array(B * B), pixels = new Uint8Array(B * B);
    await source!.paintBlocks([{ bounds, cells, pixels }], signal());
    expect([...cells.slice(0, 6)]).toEqual([FIXED_BOUNDARY, 0, 0, 0, 0, 1]);
    expect(pixels.some(Boolean)).toBe(false);
  });

  it("clips captured liquid behind terrain and supports ledge spills on unstamped dense rock", async () => {
    const biomePixels = new Uint32Array(4 * 48);
    biomePixels[4] = GENERATOR_CONFIG.solid_wall.color;
    clip.owners[1].owners[4] = -1;
    const below = { ...bounds, y: WORLD_TOP + 512 };
    clip.masks = [{ ...bounds, width: 3, height: 1, bits: Uint8Array.of(2) },
      { ...below, x: below.x + 1, width: 1, height: 1, bits: Uint8Array.of(1) }];
    const source = await createLiveLiquidSource({ seed: 55, biomePixels, scenes: [],
      preview: async () => true, loadScene: async () => null });
    const pixels = new Uint8Array(B * B), cells = new Uint16Array(B * B);
    await source!.paintBlocks([{ bounds: below, pixels, cells }], signal());
    expect([...cells.slice(0, 3)]).toEqual([FIXED_BOUNDARY, 0, FIXED_BOUNDARY]);
    const wet = new Uint8Array(3).fill(255);
    source!.clipCaptured({ ...bounds, width: 3, height: 1 }, wet);
    expect([...wet]).toEqual([0, 255, 0]);
    source!.clipCaptured({ ...below, width: 3, height: 1 }, wet.fill(255));
    expect([...wet]).toEqual([255, 255, 255]);
  });

  it("reads the lab floor down to the last displaced row and leaves stamped parallel walls untouched", async () => {
    const pixels = new Uint32Array(70 * 48), chunk = 16 * 70 + 30;
    pixels[chunk - 140] = pixels[chunk - 70] = GENERATOR_CONFIG.liquidcave.color;
    pixels[chunk] = pixels[chunk + 1] = GENERATOR_CONFIG.solid_wall.color;
    pixels[chunk - 69] = GENERATOR_CONFIG.watercave.color;
    const floors = labFloors(pixels, [-1, 0, 1], GENERATOR_CONFIG);
    const owners = new Int16Array(pixels.length).fill(-1);
    expect(activeLabFloors(floors, owners, [])).toHaveLength(0);
    owners[chunk - 70] = owners[chunk - 69] = 0;
    const cave = { x: -2048, y: 0, width: 512, height: 1139 };
    expect(activeLabFloors(floors, owners, [cave]).filter(f => f.waterCave)).toMatchObject([{ x: -2048, y: 1024, sourceY: 0 }]);
    clip.owners[1] = { width: 70, owners };
    clip.labFloors = activeLabFloors(floors, owners, [{ ...floors[0], width: 1, height: 1 }]);
    expect(clip.labFloors.map((f: { x: number }) => f.x)).toEqual([-2560, 35840 - 2560]);
    const end = LAB_FLOOR_ROWS * B;
    mocks.materials.mockResolvedValueOnce([bytes(0, { [end - 1]: water, [end]: water, [end + B]: water })]);
    const source = await createLiveLiquidSource({ seed: 55, biomePixels: pixels, scenes: [],
      preview: async () => true, loadScene: async () => null });
    const block = { bounds: { ...bounds, x: -2304, y: 1024 }, pixels: new Uint8Array(B * B), cells: new Uint16Array(B * B) };
    await source!.paintBlocks([block], signal());
    expect(block.cells[0]).toBe(1);
    expect(block.pixels[end - 1]).toBe(255);
    expect(block.pixels.subarray(end).some(Boolean)).toBe(false);
    expect(block.cells[end]).toBe(FIXED_BOUNDARY);
    expect(block.cells[end + B]).toBe(0);
    const oldCapture = new Uint8Array(6).fill(255);
    source!.clipCaptured({ x: -2049, y: 1024 + LAB_FLOOR_ROWS - 1, width: 3, height: 2 }, oldCapture);
    expect([...oldCapture]).toEqual([0, 255, 255, 255, 255, 255]);
  });

  it("reads the temple ceiling across a room and wall seam without filling air or painting the room", async () => {
    const image = decodePngToRgba(Uint8Array.from(await readFile(
      "lib/noita-telescope-vm/data/pixel_scenes/temple/altar_right.png")).buffer);
    const { width, height, data } = image;
    const room = { ...scene("temple/altar_right", 0, 1280, width), height };
    const biomePixels = new Uint32Array(4 * 48), chunk = 16 * 4 + 2;
    biomePixels[chunk] = GENERATOR_CONFIG.temple_altar_right.color;
    biomePixels[chunk + 1] = GENERATOR_CONFIG.temple_wall.color;
    clip.owners[1].owners.fill(-1, chunk, chunk + 2);
    clip.masks = [
      { ...room, y: 1284, bits: staticSceneBits(data), airBits: staticSceneBits(data, true) },
      { x: 511, y: 1535, width: 2, height: 1, bits: Uint8Array.of(1), airBits: Uint8Array.of(2) },
    ];
    const source = await createLiveLiquidSource({ seed: 55, biomePixels, scenes: [], captured: [room],
      preview: async () => true, loadScene: async () => ({ width, height, imgElement: data }) });
    const blocks = [256, 512].map(x => ({ bounds: { ...bounds, x, y: 1280 },
      cells: new Uint16Array(B * B), pixels: new Uint8Array(B * B) }));
    await source!.paintBlocks(blocks, signal());
    expect(blocks[0].cells.slice(-89, -1).every(v => v === FIXED_BOUNDARY)).toBe(true);
    expect(blocks[0].cells.at(-1)).toBe(0); // Overlap with another stamp.
    expect([...blocks[1].cells.slice(-B, -B + 4)]).toEqual([0, FIXED_BOUNDARY, FIXED_BOUNDARY, FIXED_BOUNDARY]);
    for (const block of blocks) {
      expect(block.cells.subarray(0, -B).some(Boolean)).toBe(false);
      expect(block.pixels.some(Boolean)).toBe(false);
    }
    expect(mocks.materials).not.toHaveBeenCalled();
  });

  it("lets spills enter the displayed empty altar and protects the adjacent filled one despite opposite seed rolls", async () => {
    const empty = "temple/altar_top", wet = empty + "_radioactive";
    const templates = new Map(await Promise.all([empty, wet].map(async key => {
      const image = decodePngToRgba(Uint8Array.from(await readFile(
        "lib/noita-telescope-vm/data/pixel_scenes/" + key + ".png")).buffer);
      return [key, { ...image, imgElement: image.data }] as const;
    })));
    const rooms = [wet, empty].map((key, i) => ({ ...scene(key, -512 * (i + 1), 2520, 512), height: 300 }));
    clip.owners[1].owners.fill(-1, 19 * 4, 19 * 4 + 2);
    clip.masks = rooms.map(room => {
      const { data } = templates.get(room.key)!;
      return { ...room, bits: staticSceneBits(data), airBits: staticSceneBits(data, true) };
    });
    clip.masks.push({ x: -207, y: 2603, width: 1, height: 1, bits: Uint8Array.of(1) });
    // Packed scenes drop alpha on transparent/no-write black pixels.
    const pixels = templates.get(empty)!.imgElement;
    for (let i = 0; i < pixels.length; i += 4)
      if (!(pixels[i] | pixels[i + 1] | pixels[i + 2])) pixels[i + 3] = 0;
    const loadScene = vi.fn(async (key: string) => templates.get(key));
    const source = await createLiveLiquidSource({ seed: 115240743, scenes: [], captured: rooms, staticSpills: true,
      preview: async () => true, loadScene });
    expect(loadScene).not.toHaveBeenCalled();
    const blocks = [[-256, 2304], [-256, 2560], [-512, 2560], [-768, 2560]].map(([x, y]) => ({
      bounds: { ...bounds, x, y }, cells: new Uint16Array(B * B), pixels: new Uint8Array(B * B),
    }));
    await source!.paintBlocks(blocks, signal());
    const at = (x: number, y: number) => blocks.find(({ bounds: b }) =>
      x >= b.x && x < b.x + B && y >= b.y && y < b.y + B)!.cells[(y & 255) * B + (x & 255)];
    expect([at(-100, 2544), at(-100, 2545), at(-100, 2559), at(-100, 2560)])
      .toEqual([1, STATIC_AIR, STATIC_AIR, FIXED_BOUNDARY]);
    expect([at(-136, 2560), at(-135, 2560), at(-363, 2560), at(-364, 2560)])
      .toEqual([STATIC_AIR, FIXED_BOUNDARY, STATIC_AIR, FIXED_BOUNDARY]);
    expect([at(-244, 2639), at(-244, 2640), at(-244, 2735)]).toEqual([STATIC_AIR, FIXED_BOUNDARY, 0]);
    expect(at(-207, 2603)).toBe(0); // Ambiguous overlapping stamp.
    expect(at(-712, 2590)).toBe(FIXED_BOUNDARY); // Captured radioactive liquid.
    expect(loadScene).toHaveBeenCalledTimes(2);
    expect(mocks.materials.mock.calls[0][1]).toHaveLength(1); // No readback for the static chunks.
    for (const block of blocks) expect(block.pixels.some(Boolean)).toBe(false);

    // Once the active seed's artwork is attached, reverse both directions.
    // The previous dry chamber is now wet. Spills can enter the emptied one.
    const live = await createLiveLiquidSource({ seed: 115240743, scenes: [], captured: rooms, staticSpills: true,
      liveBasins: basinPlacements(rooms), preview: async () => true, loadScene });
    await live!.paintBlocks(blocks, signal());
    expect(at(-244, 2639)).toBe(FIXED_BOUNDARY);
    expect(blocks[1].pixels[(2639 & 255) * B + (-244 & 255)]).toBe(255);
    expect(at(-712, 2590)).toBe(STATIC_AIR);
    const stale = new Uint8Array(B * B).fill(255);
    live!.clipCaptured(blocks[3].bounds, stale);
    expect(stale[30 * B + 56]).toBe(0);
    expect(stale[176 * B + 56]).toBe(255); // Separate lower cup.

    // The ordinary animation path has no preview or writable cells.
    const animation = await createLiveLiquidSource({ seed: 115240743, scenes: [], staticSpills: true,
      liveBasins: basinPlacements(rooms), loadScene });
    const visible = new Uint8Array(B * B);
    await animation!.paint(blocks[1].bounds, visible, signal());
    expect(visible).toEqual(blocks[1].pixels);
    stale.fill(255);
    animation!.clipCaptured(blocks[3].bounds, stale);
    expect(stale[30 * B + 56]).toBe(0);
    expect(stale[176 * B + 56]).toBe(255);
  });

  it("uses the right vertical owner and wraps ownership across horizontal parallel worlds", async () => {
    clip.owners.forEach((owner: any) => owner.owners.fill(-1));
    for (let plane = -1; plane <= 1; plane++) clip.owners[plane + 1].owners[plane + 1] = 0;
    mocks.materials.mockResolvedValue([bytes(lava)]);
    const source = await createLiveLiquidSource({ seed: 55, scenes: [], loadScene: async () => null });
    for (const plane of [-1, 0, 1]) for (const pw of [-1, 0, 1]) {
      const region = { ...bounds, x: -1024 + (plane + 1) * 512 + pw * 2048, y: WORLD_TOP + plane * WORLD_HEIGHT };
      const mask = new Uint8Array(B * B);
      await source!.paint(region, mask, signal());
      expect(mask.every(p => p === 255)).toBe(true);
      expect(mocks.materials.mock.calls.at(-1)!.slice(0, 3)).toEqual([55,
        [{ x0: region.x, y0: region.y, w: B, h: B }], plane]);
    }
    const captured = new Uint8Array(B * B).fill(255), calls = mocks.materials.mock.calls.length;
    await source!.paint({ ...bounds, x: 512 }, captured, signal());
    expect(mocks.materials).toHaveBeenCalledTimes(calls);
    expect(captured.every(p => p === 255)).toBe(true);
  });

  it("does not overwrite captured masks when the backend is absent or unavailable", async () => {
    clip = null;
    expect(await createLiveLiquidSource({ seed: 55, scenes: [], loadScene: async () => null })).toBeNull();
    expect(mocks.materials).not.toHaveBeenCalled();
    clip = { center: 2, owners: [-1, 0, 1].map(() => ({ width: 4, owners: new Int16Array(192) })), masks: [] };
    mocks.materials.mockResolvedValue(null);
    const source = await createLiveLiquidSource({ seed: 55, scenes: [], loadScene: async () => null });
    const captured = new Uint8Array(B * B).fill(255);
    expect(await source!.paint(bounds, captured, signal())).toBe(false);
    expect(captured.every(p => p === 255)).toBe(true);
  });

  it("uses actual terrain ownership to preserve authored fallback lava while querying a real Wang claim", async () => {
    const pixels = new Uint32Array(4 * 48);
    pixels[0] = GENERATOR_CONFIG.coalmine.color;
    pixels[1] = GENERATOR_CONFIG.lava_90percent.color;
    const layers = [
      { biomeName: "coalmine", buffer: new Uint8Array(1), validChunks: new Set(["0,0"]) },
      { biomeName: "lava_90percent", isFill: true, buffer: new Uint8Array(1), validChunks: new Set(["1,0"]) },
    ];
    const owner = createPlaneOwnership(layers, pixels, pixels, GENERATOR_CONFIG, 4);
    expect([...owner.owners.slice(0, 2)]).toEqual([0, -1]);
    clip.owners = [owner, owner, owner];
    mocks.materials.mockResolvedValue([bytes(lava)]);
    const source = await createLiveLiquidSource({ seed: 55, scenes: [], loadScene: async () => null });
    const generated = new Uint8Array(B * B);
    await source!.paint(bounds, generated, signal());
    expect(generated.every(value => value === 255)).toBe(true);
    // Authored lava's exact polygon boundary, already established separately:
    // integer chunk columns >0 and rows >=11. The live query must preserve it.
    const captured = new Uint8Array(B * B);
    for (let row = 11; row < B; row++) captured.fill(255, row * B + 1, (row + 1) * B);
    const before = captured.slice();
    await source!.paint({ ...bounds, x: bounds.x + 512 }, captured, signal());
    expect(captured).toEqual(before);
    expect(mocks.materials).toHaveBeenCalledOnce();
  });

  it("rejects stale GPU replies and never applies them after abort", async () => {
    const reply = deferred<Uint8Array[]>(); mocks.materials.mockReturnValue(reply.promise);
    const source = await createLiveLiquidSource({ seed: 55, scenes: [], loadScene: async () => null });
    const controller = new AbortController(), mask = new Uint8Array(B * B).fill(255);
    const work = source!.paint(bounds, mask, controller.signal);
    const rejected = expect(work).rejects.toMatchObject({ name: "AbortError" });
    controller.abort(); reply.resolve([bytes(0)]); await rejected;
    expect(mask.every(p => p === 255)).toBe(true);
    mocks.materials.mockClear();
    await expect(source!.paint(bounds, mask, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.materials).not.toHaveBeenCalled();
  });

  it("does not apply a scene that finishes loading after abort", async () => {
    const reply = deferred<any>(), loadScene = vi.fn(() => reply.promise);
    const source = await createLiveLiquidSource({ seed: 55, scenes: [scene("general/late", bounds.x, bounds.y, 2)], loadScene });
    const controller = new AbortController(), mask = new Uint8Array(B * B);
    const work = source!.paint(bounds, mask, controller.signal);
    const rejected = expect(work).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(loadScene).toHaveBeenCalled());
    controller.abort(); reply.resolve({ width: 2, height: 1, imgElement: sceneBytes([lava, blood]) });
    await rejected; expect(mask.every(p => p === 0)).toBe(true);
  });

  it("rejects unaligned blocks and wrong mask lengths before a GPU query", async () => {
    const source = await createLiveLiquidSource({ seed: 55, scenes: [], loadScene: async () => null });
    for (const [region, size] of [[{ ...bounds, x: bounds.x + 1 }, B * B], [bounds, B * B - 1],
      [{ ...bounds, width: 512 }, 512 * B]] as const)
      await expect(source!.paint(region, new Uint8Array(size), signal())).rejects.toThrow();
    expect(mocks.materials).not.toHaveBeenCalled();
  });

  it("preserves each reply's block and vertical orientation for two live queries", async () => {
    const upper = { ...bounds, x: -256, y: 1792 }, lower = { ...upper, y: 2048 };
    const radioactive = material("radioactive_liquid");
    const upperSpot = (2010 - upper.y) * B + (-210 - upper.x);
    const lowerSpot = (2210 - lower.y) * B + (-176 - lower.x);
    mocks.materials.mockResolvedValueOnce([bytes(rock, { [upperSpot]: radioactive }), bytes(rock, { [lowerSpot]: water })]);
    const source = await createLiveLiquidSource({ seed: 1152407443, scenes: [], loadScene: async () => null });
    const blocks = [upper, lower].map(bounds => ({ bounds, pixels: new Uint8Array(B * B) }));
    expect(await source!.paintBlocks(blocks, signal())).toBe(true);
    expect(mocks.materials).toHaveBeenCalledExactlyOnceWith(1152407443,
      [{ x0: -256, y0: 1792, w: B, h: B }, { x0: -256, y0: 2048, w: B, h: B }], 0, expect.any(AbortSignal));
    for (const [index, p] of [upperSpot, lowerSpot].entries()) {
      expect(blocks[index].pixels.indexOf(255)).toBe(p);
      expect(blocks[index].pixels.lastIndexOf(255)).toBe(p);
    }
    blocks[1].bounds = { ...lower, y: lower.y + WORLD_HEIGHT };
    await expect(source!.paintBlocks(blocks, signal())).rejects.toThrow(/plane/);
    expect(mocks.materials).toHaveBeenCalledOnce();
  });

  it("ignores a previous generation of the same seed before and after a GPU reply", async () => {
    clip.worldCacheKey = "previous";
    const input = { seed: 55, worldCacheKey: "current", scenes: [], loadScene: async () => null };
    expect(await createLiveLiquidSource(input)).toBeNull();
    clip.worldCacheKey = "current";
    let active = true;
    const reply = deferred<Uint8Array[]>(); mocks.materials.mockReturnValueOnce(reply.promise);
    const source = await createLiveLiquidSource({ ...input, current: () => active });
    const mask = new Uint8Array(B * B);
    const pending = source!.paint(bounds, mask, signal());
    active = false; reply.resolve([bytes(water)]);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(mask.includes(255)).toBe(false);
  });
});
