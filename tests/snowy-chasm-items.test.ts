import { expect, it } from "vitest";
import { hydrateBakedGeneration, type BakedGenerationFile } from "../src/telescope/baked-generation";
import { repairSnowyChasmItems } from "../src/telescope/snowy-chasm-items";

// Placements and pickup records from the previous Nightmare and NG+ generators.
const altar = { x: -10239, y: 7770, width: 20, height: 30, name: "potion_altar",
  key: "general/potion_altar", variantKey: "biome=fungicave", imgData: null };
const potion = { type: "item", item: "potion", material: "lava", x: -10229, y: 7779,
  biome: "winter_caves", originalBiome: "fungicave", originalX: -10229, originalY: 7781 };
const spell = { type: "item", item: "spell", spell: "PINGPONG_PATH", x: 26101, y: 11287,
  biome: "winter_caves", originalBiome: "wandcave", originalX: 26101, originalY: 11287 };

it("requires the matching altar marker and original placement before dropping an old pickup", () => {
  const keep = [
    { ...potion, originalX: undefined }, { ...potion, y: 7780 }, { ...potion, biome: "fungicave" },
    { ...potion, item: "heart" }, { ...spell, originalY: 11288 }, { ...spell, item: "music_machine" },
    { ...spell, item: "treasure" }, { ...spell, type: "shop" }, { ...spell, originalBiome: undefined },
  ];
  expect(repairSnowyChasmItems(keep, [altar])).toBe(keep);
  expect(repairSnowyChasmItems([potion], [{ ...altar, x: altar.x + 1 }])).toEqual([potion]);
  const old = [keep[0], potion, { ...potion, item: "pouch" }, spell, ...keep.slice(1)];
  const before = structuredClone(old);
  expect(repairSnowyChasmItems(old, [altar])).toEqual(keep);
  expect(repairSnowyChasmItems(old, [{ key: "general/potion_altar_vault", x: -10238, y: 7775 }])).toEqual(keep);
  expect(old).toEqual(before);
});

it("removes only the stale baked pickup and rebuilds the selected-seed report", () => {
  const file: BakedGenerationFile = {
    version: 1, seed: 786433191, gameMode: "nightmare", ngPlus: 0, isNGP: false,
    worldSize: 64, worldCenter: 32, parallelWorlds: [0], biomeDataW: 64, biomeDataH: 48,
    biomeDataPixels: Buffer.alloc(64 * 48 * 4).toString("base64"),
    poisByPW: { "0,0": [potion] }, pixelScenesByPW: { "0,0": [altar] },
    reportInventory: { seed: 786433191, version: 3, worlds: { 0: { spells: {}, materials: { lava: [1, 0] }, ukkos: {} } } },
  };
  const result = hydrateBakedGeneration([file]);
  expect(result.poisByPW["0,0"].find(p => p.item === "potion")).toBeUndefined();
  expect(result.pixelScenesByPW["0,0"][0]).toMatchObject(altar);
  expect(result.reportInventory?.worlds[0].materials).toEqual({});
  expect(file.poisByPW["0,0"]).toEqual([potion]);
  const ng = hydrateBakedGeneration([{ ...file, gameMode: "normal", seed: 88487408, ngPlus: 4, isNGP: true,
    parallelWorlds: [1], poisByPW: { "1,0": [spell] }, pixelScenesByPW: { "1,0": [] } }]);
  expect(ng.poisByPW["1,0"].find(p => p.spell === spell.spell)).toBeUndefined();
});
