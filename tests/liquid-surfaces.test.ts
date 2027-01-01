import { readFile } from "node:fs/promises";
import JSZip from "jszip";
import { MATERIAL_NAMES_BY_ID as GAME_MATERIALS } from "../lib/noita-telescope-vm/js/engine_resolve/engine_data.js";
import {
  MATERIAL_TYPE_BY_NAME,
  MATERIAL_TYPE_KEYS,
} from "../lib/noita-telescope-vm/js/engine_resolve/edge_data.js";
import { describe, it, expect } from "vitest";
import {
  liquidMaterialIds,
  liquidSpawnLayer,
  findLiquidSurfaces,
  createLiquidSurfacePainter,
} from "../src/telescope/liquid-surfaces";
describe("flat authored liquid surfaces", () => {
  it("covers submerged spawn markers without changing the original spawn or an air pocket", () => {
    const water = 0x1250a0, spawn = 0xff00, air = 0xff1122;
    const layer = { width: 7, mapH: 3, buffer: new Uint8Array(7 * 7 * 3) };
    const paint = (cell: number, rgb: number) => layer.buffer.set([rgb >> 16, rgb >> 8, rgb], cell * 3);
    for (let i = 28; i < 42; i++) paint(i, water);
    paint(36, spawn);
    paint(38, air);
    paint(40, spawn);
    paint(33, 0); // Only the horizontal neighbors match here.
    const original = layer.buffer.slice();
    const result = liquidSpawnLayer(layer, new Map([[water, 56]]), new Set([spawn]), new Set([56]));
    expect(layer.buffer).toEqual(original);
    original.copyWithin(36 * 3, 35 * 3, 36 * 3);
    expect(result.buffer).toEqual(original);
  });

  it("fills prop markers at either end of a submerged shelf but never across open air", () => {
    const layer = { width: 7, mapH: 3, buffer: new Uint8Array(7 * 7 * 3) };
    const water = 0x2f554c, spawn = 0xc88d1a;
    const set = (i: number, c: number) => layer.buffer.set([c >> 16, c >> 8, c], i * 3);
    layer.buffer.fill(255);
    for (let i = 29; i <= 33; i++) set(i, water);
    for (let i = 37; i <= 39; i++) set(i, water);
    set(36, spawn); set(40, spawn);
    const paint = () => liquidSpawnLayer(layer, new Map([[water, 56]]), new Set([spawn]), new Set([56]));
    expect(paint().buffer.slice(108, 123)).toEqual(layer.buffer.slice(87, 102));
    set(35, 0); set(47, 0);
    expect(paint()).toBe(layer);
  });

  const steppedPool = () => {
    const GW = 10, GH = 8, mat = new Uint16Array(GW * GH), cov = new Float32Array(GW * GH);
    for (let y = 2; y <= 5; y++) for (let x = y === 2 ? 4 : 1; x <= 6; x++) {
      mat[y * GW + x] = 57; cov[y * GW + x] = 1;
    }
    return { GW, GH, mat, cov };
  };

  it("gives touching steps of one liquid pool a common area-preserving level", () => {
    const lattice = steppedPool(), before = { mat: lattice.mat.slice(), cov: lattice.cov.slice() };
    expect(findLiquidSurfaces(lattice, new Set([56]), 2)).toEqual([
      { left: -477, right: -447, y: -7148, sourceY: -7153, material: 56 },
      { left: -507, right: -477, y: -7148, sourceY: -7143, material: 56 },
    ]);
    expect(lattice.mat).toEqual(before.mat);
    expect(lattice.cov).toEqual(before.cov);
  });

  it("respects row ends, lookup changes and the highest stored material code", () => {
    const GW = 6, GH = 3, mat = new Uint16Array(GW * GH), cov = new Float32Array(GW * GH);
    // These four samples form two runs on different rows, including the
    // final cell in row one and the first cell in row two.
    mat.fill(65535, 10, 14);
    cov.fill(0.5, 10, 14);
    const ids = new Set([65534]);
    expect(findLiquidSurfaces({ GW, GH, mat, cov }, ids, 2, 100)).toEqual([
      { left: -477, right: -457, y: -7063, material: 65534 },
      { left: -517, right: -497, y: -7053, material: 65534 },
    ]);
    ids.clear();
    expect(findLiquidSurfaces({ GW, GH, mat, cov }, ids, 2, 100)).toEqual([]);
  });

  it("does not merge pools across a rock separator or across different materials", () => {
    const separated = steppedPool();
    for (let y = 3; y <= 5; y++) separated.mat[y * separated.GW + 4] = 9;
    const separate = findLiquidSurfaces(separated, new Set([56]), 2);
    expect(separate.map(s => s.y)).toEqual([-7153, -7143]);
    expect(separate.every(s => s.sourceY === undefined)).toBe(true);
    const mixed = steppedPool();
    for (let y = 2; y <= 5; y++) for (let x = 4; x <= 6; x++) mixed.mat[y * mixed.GW + x] = 81;
    expect(findLiquidSurfaces(mixed, new Set([56, 80]), 2).map(s => [s.material, s.y, s.sourceY])).toEqual([
      [80, -7153, undefined], [56, -7143, undefined],
    ]);
  });

  it("clears the old high surface and fills the low side without changing rocks or the bottom", () => {
    const w = 16, h = 32, original = new Int16Array(w * h), pixels = new Uint8ClampedArray(w * h * 4);
    for (let x = 0; x < w; x++) for (let y = (x < 8 ? 8 : 18) + x % 3 - 1; y < 26; y++) original[y * w + x] = 56;
    original[10 * w + 3] = 8; original[19 * w + 9] = 135;
    original.forEach((id, i) => { if (id) pixels.set([id, 0, 0, 255], i * 4); });
    const before = pixels.slice(), sample = (x: number, y: number) => original[y * w + x] ?? 0;
    createLiquidSurfacePainter([
      { left: 0, right: 8, y: 13, sourceY: 8, material: 56 },
      { left: 8, right: 16, y: 13, sourceY: 18, material: 56 },
    ], 35840)(pixels, 0, 0, w, h, sample, () => 0xff000038);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (original[i] !== 0 && original[i] !== 56) expect([...pixels.slice(i * 4, i * 4 + 4)]).toEqual([...before.slice(i * 4, i * 4 + 4)]);
      else expect(pixels[i * 4 + 3], `${x},${y}`).toBe(y >= 13 && y < 26 ? 255 : 0);
    }
  });

  it("distinguishes liquids from powdered metals using inherited liquid_sand", () => {
    const ids = liquidMaterialIds(
      `<Materials>
      <CellData name="water" cell_type="liquid" liquid_sand="0"></CellData>
      <CellData name="gold" cell_type="liquid" liquid_sand="1"></CellData>
      <CellDataChild name="blood" _parent="water"></CellDataChild>
      <CellDataChild name="copper" _parent="gold"></CellDataChild>
      <CellData name="rock" cell_type="solid"></CellData></Materials>`,
      ["air", "water", "gold", "blood", "copper", "rock"],
    );
    expect([...ids]).toEqual([1, 3]);
  });
  it("finds a straight pool even when neighbor-majority copied its id into zero coverage above", () => {
    const mat = new Uint16Array(4 * 4),
      cov = new Float32Array(4 * 4);
    for (let x = 1; x <= 2; x++) {
      mat[4 + x] = 57;
      mat[8 + x] = 57;
      cov[8 + x] = 1;
    }
    const surfaces = findLiquidSurfaces(
      { GW: 4, GH: 4, mat, cov },
      new Set([56]),
      70,
    );
    expect(surfaces).toEqual([
      { left: -17915, right: -17895, y: -7153, material: 56 },
    ]);
    expect(
      findLiquidSurfaces({ GW: 4, GH: 4, mat, cov }, new Set([135]), 70),
    ).toEqual([]);
  });
  it("levels only the free surface, preserving rocks, powders, and liquid bottoms", () => {
    const w = 16,
      h = 20,
      original = new Int16Array(w * h),
      pixels = new Uint8ClampedArray(w * h * 4);
    for (let x = 0; x < w; x++)
      for (let y = 8 + (x % 3); y < 16; y++) original[y * w + x] = 56;
    original[10 * w + 2] = 135;
    original[9 * w + 3] = 8;
    pixels.fill(255);
    const sample = (x: number, y: number) =>
      x >= 0 && x < w && y >= 0 && y < h ? original[y * w + x] : 0;
    const paint = createLiquidSurfacePainter(
      [{ left: 0, right: 16, y: 10, material: 56 }],
      35840,
    );
    paint(pixels, 0, 0, w, h, sample, () => 0xff112233);
    for (let x = 0; x < w; x++)
      for (let y = 4; y < 10; y++)
        if (original[y * w + x] === 56)
          expect(pixels[(y * w + x) * 4 + 3]).toBe(0);
    expect(pixels[(10 * w + 2) * 4]).toBe(255); // powder unchanged
    expect(pixels[(9 * w + 3) * 4]).toBe(255); // rock unchanged
    expect(pixels[(16 * w + 1) * 4]).toBe(255); // outside surface band
  });
  it("produces identical surface pixels for independent tiles across a seam", () => {
    const paint = createLiquidSurfacePainter(
      [{ left: 0, right: 32, y: 10, material: 56 }],
      35840,
    );
    const sample = (x: number, y: number) =>
      y >= 8 + (x % 4) && y < 20 ? 56 : 0;
    const full = new Uint8ClampedArray(32 * 24 * 4).fill(255),
      parts = new Uint8ClampedArray(full.length);
    paint(full, 0, 0, 32, 24, sample, () => 0xff112233);
    for (const x of [0, 16]) {
      const tile = new Uint8ClampedArray(16 * 24 * 4).fill(255);
      paint(tile, x, 0, 16, 24, sample, () => 0xff112233);
      for (let y = 0; y < 24; y++)
        parts.set(
          tile.subarray(y * 16 * 4, (y + 1) * 16 * 4),
          (y * 32 + x) * 4,
        );
    }
    expect(parts).toEqual(full);
  });
});

describe("classification from shipped Noita materials.xml", () => {
  it("excludes desert ground, loose sand, gunpowder and powdered metals from leveling", async () => {
    const zip = await JSZip.loadAsync(
      await readFile(new URL("../public/data.zip", import.meta.url)),
    );
    const xml = await zip.file("data/materials.xml")!.async("string");
    const ids = liquidMaterialIds(xml, GAME_MATERIALS);
    for (const name of [
      "sand_static",
      "sand",
      "sandstone",
      "soil",
      "soil_lush",
      "snow",
      "coal",
      "gunpowder",
      "gunpowder_explosive",
      "gold",
      "copper",
      "brass",
      "silver",
      "diamond",
      "purifying_powder",
    ]) {
      const id = GAME_MATERIALS.indexOf(name);
      expect(id, `No engine material for ${name}`).toBeGreaterThanOrEqual(0);
      expect(ids.has(id), `${name} MUST NOT be leveled as a fluid`).toBe(false);
    }
    for (const name of [
      "water",
      "water_static",
      "blood",
      "oil",
      "acid",
      "lava",
      "magic_liquid_charm",
    ]) {
      expect(
        ids.has(GAME_MATERIALS.indexOf(name)),
        `${name} should be recognized as fluid`,
      ).toBe(true);
    }
    // Independent generated engine type table classifies sand/powder separately.
    // Check the whole shader material list, not only the hand-selected examples.
    let powders = 0;
    GAME_MATERIALS.forEach((name, id) => {
      if (
        MATERIAL_TYPE_KEYS[
          (MATERIAL_TYPE_BY_NAME as Record<string, number>)[name]
        ] !== "sand"
      )
        return;
      expect(
        ids.has(id),
        `engine sand/powder ${name} was treated as fluid`,
      ).toBe(false);
      powders++;
    });
    expect(powders).toBeGreaterThan(50);
  });
  it("does not treat an unknown flag or commented-out definition as liquid", () => {
    const xml = `<Materials>
      <CellData name="sand_static" cell_type="liquid" liquid_sand="1" liquid_static="1" />
      <!-- <CellData name="sand_static" cell_type="liquid" liquid_sand="0" /> -->
      <CellData name="unknown" cell_type="liquid" />
      <CellDataChild name="unknown_child" _parent="missing" cell_type="liquid" />
    </Materials>`;
    expect([
      ...liquidMaterialIds(xml, ["sand_static", "unknown", "unknown_child"]),
    ]).toEqual([]);
  });
});
