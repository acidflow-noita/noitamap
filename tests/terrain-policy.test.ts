import { createPixelTerrainOwnership } from '../src/telescope/mountain-terrain-ownership';
import { describe, it, expect } from "vitest";
import {
  createTerrainOwnership,
  createPlaneOwnership,
  createBackgroundOwnership,
  BIOME_BACKGROUND_MAP,
  isRepeatedTempleTemplate,
  sceneBiomeNames,
} from "../src/telescope/terrain-policy";
import {
  planeAtWorldY,
  prepareTerrainPlane,
} from "../src/telescope/terrain-planes";
import {
  compositeTerrain,
  copyTextureRow,
  textureColor,
} from "../src/telescope/terrain-backgrounds";
import { terrainTileKey } from "../src/telescope/terrain-tile-store";
import { flagWaterShores, SHORE_DONOR_FLAG, WATER_SHORE_FLAG } from "../src/telescope/water-shore";

it("keeps captured water and resolves temple shores at each world's own coordinates", () => {
  const width = 64, row = 22, col = 60, index = row * width + col;
  const temple = 0x006c42, water = 0x0000ff;
  const pixels = new Uint32Array(width * 48);
  const validChunks = new Set<string>();
  for (let y = row - 1; y <= row + 1; y++) {
    for (let x = col - 1; x <= col + 1; x++) {
      pixels[y * width + x] = temple;
      validChunks.add(`${x},${y}`);
    }
  }
  pixels[index] = water;
  const layers = [{ biomeName: "wandcave", buffer: new Uint8Array(3), validChunks }];
  const config = { water: { color: water }, wandcave: { color: temple, wangFile: "temple" } };
  const terrain = createPlaneOwnership(layers, pixels, pixels, config, width);
  const flags = new Uint16Array(pixels.length);
  flagWaterShores(flags, terrain);
  expect(flags[index]).toBe(WATER_SHORE_FLAG);
  expect(flags[index + 1]).toBe(SHORE_DONOR_FLAG);
  const samples = (dx: number, dy: number) => [-36, 28, 92].map(cx =>
    terrain.names[terrain.at(cx * 512 + dx, 8 * 512 + dy)]);
  expect(samples(256, 256)).toEqual([undefined, undefined, undefined]);
  expect(samples(510, 377)).toEqual(["wandcave", "wandcave", "wandcave"]);
  expect(samples(511, 3)).toEqual([undefined, "wandcave", undefined]);
  const noDonor = createPlaneOwnership([], pixels, pixels, config, width);
  expect(noDonor.owners[index]).toBe(-1);
});

it("lets Hell's terrain extend into the altar above it without claiming adjoining rooms", () => {
  const width = 64, col = 31, row = 21, altar = row * width + col;
  const source = new Uint32Array(48 * width);
  source[altar] = source[altar - width] = 1;
  source[altar + 1] = 2;
  source[altar + width] = source[altar + width + 1] = 3;
  const paint = new Uint32Array(source.length).fill(4);
  const config = { temple_altar: { color: 1 }, dragoncave: { color: 2 },
    snowcastle: { color: 3, wangFile: "snowcastle" }, the_end: { color: 4, wangFile: "hell" } };
  const layers = [{ biomeName: "snowcastle", buffer: new Uint8Array(3),
    validChunks: new Set([`${col},${row + 1}`, `${col + 1},${row + 1}`]) }];
  const hell = createPlaneOwnership(layers, source, paint, config, width, undefined, 1);
  expect(hell.hellRims).toEqual([altar]);
  expect(hell.names[hell.owners[altar]]).toBe("the_end");
  expect(hell.owners[altar + 1]).toBe(-1);
  expect(hell.owners[altar - width]).toBe(-1);
  expect(createPlaneOwnership(layers, source, source, config, width).owners[altar]).toBe(-1);
  expect(createPlaneOwnership(layers, source, paint, config, width, undefined, -1).owners[altar]).toBe(-1);
});

it("keeps the Mines' wobbled terrain and cave background inside the physical mountain stub", () => {
  const pixels = new Uint32Array(70 * 48).fill(0x36d517);
  pixels[14 * 70 + 37] = 0xd57917;
  pixels[14 * 70 + 38] = 0xe08080;
  pixels[13 * 70 + 37] = 0x408080; // Mountain artwork above the Mines
  const layers = [{ biomeName: "coalmine", buffer: new Uint8Array(3), validChunks: new Set(["37,14"]) }];
  const config = { coalmine: { color: 0xd57917, wangFile: "mines" } };
  const terrain = createPixelTerrainOwnership(layers, pixels, pixels, config, 70);
  const background = createBackgroundOwnership(terrain, pixels, config, 0, true);
  for (const owner of [terrain, background]) {
    expect(owner.at(1540, 288)).toBe(0);
    const wall = owner.at(1542, 312);
    expect(owner.names[wall]).toBe('mountain_right_stub');
    expect(BIOME_BACKGROUND_MAP[owner.names[wall]]).toBeUndefined();
    expect(owner.at(1576, 288)).toBe(wall);
    expect(owner.at(1577, 288)).toBe(-1); // no left-neighbour weight at subX 41
    expect(owner.at(1576 - 35840, 288)).toBe(-1); // truncated center is already at 41
    expect(owner.at(1571, 379)).toBe(wall);
    expect(owner.at(1571, 380)).toBe(-1);
    expect(owner.at(1578, 288)).toBe(-1);
    expect(owner.at(1536, 401)).toBe(0);
    expect(owner.at(1536 - 35840, 401)).toBe(-1);
    expect(owner.at(1536 + 35840, 401)).toBe(0);
    expect(owner.at(1430, -5)).toBe(-1);
  }
  expect(createPixelTerrainOwnership([], pixels, pixels, config, 70).at(1540, 288)).toBe(-1);
  expect(createPixelTerrainOwnership(layers, pixels, pixels, config, 70, undefined, 1).at(1540, 288)).toBe(-1);
  pixels[14 * 70 + 37] = 0xe08080;
  expect(createPixelTerrainOwnership(layers, pixels, pixels, config, 70).at(1542, 312)).toBe(-1);
});
it("does not paint winter cave bounding boxes or fill biomes over static brown rock", () => {
  const pixels = new Uint32Array(70 * 48).fill(2);
  pixels[70 * 20 + 15] = 1;
  const layers = [
    {
      biomeName: "winter_caves",
      buffer: new Uint8Array(4),
      validChunks: new Set(["15,20", "16,20"]),
      w: 2000,
      h: 2000,
    },
    {
      biomeName: "winter",
      isFill: true,
      buffer: null,
      validChunks: new Set(["16,20"]),
    },
  ];
  const policy = createTerrainOwnership(
    layers,
    pixels,
    {
      winter_caves: { color: 1, wangFile: "snowchasm.png" },
      winter: { color: 2, fillMaterial: "rock" },
    },
    70,
  );
  expect(policy.at(15 * 512 - 17920, 20 * 512 - 7168)).toBe(0);
  expect(policy.at(16 * 512 - 17920, 20 * 512 - 7168)).toBe(-1);
  expect(policy.at(14 * 512 - 17920, 20 * 512 - 7168)).toBe(-1);
});
it("keeps statically painted room exclusions even when they have buffers", () => {
  const p = new Uint32Array(70 * 48).fill(1);
  const policy = createTerrainOwnership(
    [
      {
        biomeName: "dragoncave",
        buffer: new Uint8Array(4),
        validChunks: new Set(["1,1"]),
      },
    ],
    p,
    { dragoncave: { color: 1, wangFile: "static.png" } },
    70,
  );
  expect(policy.at(-17408, -6656)).toBe(-1);
});
it("covers all three vertical planes with no gaps/overlap at the seams", () => {
  expect(
    [-31744, -7169, -7168, 17407, 17408, 41983, 41984].map(planeAtWorldY),
  ).toEqual([-1, -1, 0, 0, 1, 1, null]);
});
it("keeps background texture world anchoring at native resolution", () => {
  const texture = {
    width: 2,
    height: 1,
    data: new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255]),
  };
  expect(textureColor(texture, 0, 0)).toBe(0xff010203);
  expect(textureColor(texture, 1, 0)).toBe(0xff040506);
  expect(textureColor(texture, -1, 0)).toBe(0xff040506);
  expect(compositeTerrain(0, 0xff010203)).toBe(0xff010203);
  expect(compositeTerrain(0x800000ff, 0xffff0000)).toBe(0xff7f0080);
});
it("copies a wrapped background row at a negative offset without modifying adjacent pixels", () => {
  const texture = { width: 3, height: 2, data: Uint8ClampedArray.from({ length: 24 }, (_, i) => i) };
  const result = new Uint8ClampedArray(36).fill(255);
  copyTextureRow(result, 4, texture, -1, -1, 7);
  const expected = new Uint8ClampedArray(36).fill(255);
  for (let col = 0; col < 7; col++) {
    const color = textureColor(texture, col - 1, -1);
    expected.set([color >>> 16 & 255, color >>> 8 & 255, color & 255, color >>> 24], 4 + col * 4);
  }
  expect(result).toEqual(expected);
});

it("never confuses cached terrain between seed, plane, world or geometry", () => {
  const key = terrainTileKey(1, "normal", 0, 0, "bounds", 4, 0, 0);
  expect(key).not.toBe(terrainTileKey(1, "normal", 1, 0, "bounds", 4, 0, 0));
  expect(key).not.toBe(terrainTileKey(2, "normal", 0, 0, "bounds", 4, 0, 0));
  expect(key).not.toBe(terrainTileKey(1, "normal", 0, 1, "bounds", 4, 0, 0));
});

it("heaven and hell reuse source Wang buffers; row broadcast changes materials only", async () => {
  const pixels = new Uint32Array(70 * 48).fill(2);
  pixels.fill(3, 0, 70);
  pixels.fill(4, 47 * 70);
  const tileLayers = [
    {
      buffer: new Uint8Array([10, 20, 30]),
      biomeName: "coalmine",
      validChunks: new Set(["35,15"]),
    },
  ];
  const gen = {
    biomeData: { pixels },
    tileLayers,
    seed: 786433191,
    isNGP: false,
  };
  for (const plane of [-1, 1] as const) {
    const vertical = await prepareTerrainPlane(gen, plane);
    expect(vertical.tileLayers).toBe(tileLayers);
    expect(vertical.tileLayers[0].buffer).toBe(tileLayers[0].buffer);
    expect(vertical.sourceBiomeData).toBe(gen.biomeData);
    expect(new Set(vertical.biomeData.pixels)).toEqual(
      new Set([plane < 0 ? 3 : 4]),
    );
    expect(await prepareTerrainPlane(gen, plane)).toBe(vertical);
  }
  expect(pixels[70 * 15 + 35]).toBe(2);
});
it("vertical material bands cannot fill main-world gaps, static rock or holy mountains", () => {
  const source = new Uint32Array(70 * 48).fill(9),
    paint = new Uint32Array(70 * 48).fill(3);
  source[70 * 15 + 35] = 1;
  source[70 * 16 + 35] = 2;
  const layers = [
    {
      biomeName: "coalmine",
      buffer: new Uint8Array(3),
      validChunks: new Set(["35,15", "36,15"]),
    },
    {
      biomeName: "temple_altar",
      buffer: new Uint8Array(3),
      validChunks: new Set(["35,16"]),
    },
  ];
  const config = {
    coalmine: { color: 1, wangFile: "mines" },
    temple_altar: { color: 2, wangFile: "temple" },
    the_sky: { color: 3, wangFile: "sky" },
  };
  const ownership = createPlaneOwnership(layers, source, paint, config, 70);
  expect(ownership.names[ownership.at(0, 512)]).toBe("the_sky");
  expect(ownership.at(512, 512)).toBe(-1);
  expect(ownership.at(0, 1024)).toBe(-1);
  expect(ownership.at(0, 1536)).toBe(-1);
});

it("shades repeated temple islands without repainting the main-world static temples", () => {
  const source = new Uint32Array(70 * 48).fill(9);
  const layers = ["biome_potion_mimics", "biome_darkness", "temple_altar", "dragoncave"].map((biomeName, i) => {
    source[70 * 5 + 30 + i] = i + 1;
    return { biomeName, buffer: new Uint8Array(3), validChunks: new Set([`${30 + i},5`, `${30 + i},6`]) };
  });
  const config = Object.fromEntries(layers.map((layer, i) => [layer.biomeName, { color: i + 1, wangFile: "template" }]));
  config.the_sky = { color: 7, wangFile: "sky" };
  config.the_end = { color: 8, wangFile: "hell" };
  const main = createPlaneOwnership(layers, source, source, config, 70);
  for (let i = 0; i < 4; i++) expect(main.owners[70 * 5 + 30 + i]).toBe(-1);
  for (const color of [7, 8]) {
    const vertical = createPlaneOwnership(layers, source, new Uint32Array(source.length).fill(color), config, 70);
    for (let i = 0; i < 2; i++) {
      expect(vertical.names[vertical.owners[70 * 5 + 30 + i]]).toBe(color === 7 ? "the_sky" : "the_end");
      // A template bounding box must not steal cells of a different source biome.
      expect(vertical.owners[70 * 6 + 30 + i]).toBe(-1);
    }
    for (let i = 2; i < 4; i++) expect(vertical.owners[70 * 5 + 30 + i]).toBe(-1);
  }
  expect(isRepeatedTempleTemplate({ key: "static_tile/temples-assets/potion_mimics" })).toBe(true);
  expect(isRepeatedTempleTemplate({ key: "static_tile/temples-assets/darkness" })).toBe(true);
  expect(isRepeatedTempleTemplate({ key: "temple/altar" })).toBe(false);
});

it("hell's native background continues through gaps without adding terrain", () => {
  const pixels = new Uint32Array(70 * 48).fill(3);
  const terrain = createTerrainOwnership([], pixels, {}, 70);
  const background = createBackgroundOwnership(
    terrain,
    pixels,
    { the_end: { color: 3, wangFile: "end" } },
    1,
  );
  expect(terrain.at(0, 1024)).toBe(-1);
  expect(background.names[background.at(0, 1024)]).toBe("the_end");
  expect(createBackgroundOwnership(terrain, pixels, {}, 0)).toBe(terrain);
});

it("leaves existing Friend and hidden-cavern rock to the static map", () => {
  const pixels = new Uint32Array(70 * 48).fill(99);
  const names = ["friend_1", "friend_2", "friend_3", "friend_4", "friend_5", "friend_6", "winter", "solid_wall_hidden_cavern"];
  const config = Object.fromEntries(names.map((name, i) => [name, { color: i + 1, fillMaterial: 'rock_hard_border' }]));
  const layers = names.map((biomeName, i) => {
    pixels[70 * 20 + i] = i + 1;
    return { biomeName, isFill: true, buffer: null, validChunks: new Set([`${i},20`, `${i},21`]) };
  });
  const main = createPlaneOwnership(layers, pixels, pixels, config, 70);
  expect([...main.owners].every(id => id === -1)).toBe(true);
  const vertical = createPlaneOwnership(layers, pixels, pixels.slice(), config, 70);
  expect([...vertical.owners].every(id => id === -1)).toBe(true);
});

it("resolves the Friend room aliases to the same cave backdrop in native composition", () => {
  for (const key of ["general/friendroom", "general/cavern"])
    expect(sceneBiomeNames({ key, variantKey: 'biome=general' })[0]).toBe('friend_1');
  expect(sceneBiomeNames({ key: 'snowcastle/cavern', variantKey: 'biome=snowcastle' })[0]).toBe('snowcastle');
  expect(sceneBiomeNames({ key: 'general/solid_wall_hidden_cavern', variantKey: 'biome=general' })[0]).toBe('solid_wall_hidden_cavern');
});
