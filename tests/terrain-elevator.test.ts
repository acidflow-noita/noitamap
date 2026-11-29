import { expect, it } from "vitest";
import { bottomElevatorColumns, lowerPlaneSpawnInputs } from "../src/telescope/terrain-elevator";
import { createBackgroundOwnership, createPlaneOwnership } from "../src/telescope/terrain-policy";
const ROBOT = 0xff4e5267;
function stub(x = 2, y = 47) {
  return {
    biomeName: "robobase",
    buffer: new Uint8Array(51 * 55 * 3),
    minX: x,
    minY: y,
    width: 51,
    mapH: 51,
    w: 510,
    h: 510,
    validChunks: new Set([`${x},${y}`]),
  };
}
it("detects only the real isolated bottom-row elevator stub, not the ordinary Power Plant", () => {
  const pixels = new Uint32Array(70 * 48).fill(0xff3d3d3d);
  pixels[47 * 70 + 2] = ROBOT;
  const elevator = stub(),
    ordinary = { ...stub(59, 35), validChunks: new Set(["59,35", "59,36"]) };
  const layers = [
    elevator,
    ordinary,
    { ...stub(3), biomeName: "the_end" },
    { ...stub(4), isFill: true },
  ];
  expect(bottomElevatorColumns(layers, pixels, 70)).toEqual([2]);
  expect(bottomElevatorColumns([stub(3)], pixels, 70)).toEqual([]);
  expect(bottomElevatorColumns([stub(2, 46)], pixels, 70)).toEqual([]);
});
it("uses actual chunk ownership instead of hardcoding the NG0 shaft coordinate", () => {
  const pixels = new Uint32Array(72 * 48);
  pixels[47 * 72 + 5] = ROBOT;
  const elevator = stub(5);
  expect(bottomElevatorColumns([elevator], pixels, 72)).toEqual([5]);
});

it("keeps the Power Plant backdrop in every shaft cell and both endpoint rooms in each world", () => {
  const width = 70, pixels = new Uint32Array(width * 48), lower = new Uint32Array(pixels.length);
  const config = { robobase: { color: ROBOT, wangFile: "robobase" } };
  // A separate region higher in the same column must not project into the lower shaft.
  const layers = [stub(), { ...stub(2, 15), validChunks: new Set(["2,15", "3,15"]) }];
  for (const cell of [47 * width + 2, 15 * width + 2, 15 * width + 3]) pixels[cell] = ROBOT;
  lower.fill(ROBOT);
  const main = createPlaneOwnership(layers, pixels, pixels, config, width);
  const hell = createPlaneOwnership(layers, pixels, lower, config, width, undefined, 1);
  const bg = createBackgroundOwnership(hell, lower, config, 1);
  for (const pw of [-2, -1, 0, 1, 2]) {
    const x = (-33 + pw * width) * 512;
    expect(main.names[main.at(x, 33 * 512)]).toBe("robobase");
    expect(hell.names[hell.at(x, 33 * 512)]).toBe("robobase");
    for (let row = 0; row < 47; row++) {
      const localY = (row - 14) * 512;
      expect(hell.at(x, localY)).toBe(-1);
      expect(bg.names[bg.at(x, localY)]).toBe("robobase");
    }
    expect(hell.names[hell.at(x + 512, 512)]).toBe("robobase");
  }
});

it("scans real endpoints and neighboring chunks while skipping the empty shaft", () => {
  const x = -33 * 512;
  const spawns = [
    { x, y: 34 * 512 - 24570 }, { x: x + 511, y: 81 * 512 - 24571 },
    { x, y: 81 * 512 - 24570 }, { x: x + 512, y: 0 },
  ];
  for (const pw of [-1, 0, 1])
    expect(lowerPlaneSpawnInputs(spawns, [2], 70, pw, false)).toEqual(spawns.slice(2));
  expect(lowerPlaneSpawnInputs(spawns, [], 70, 0, false)).toBe(spawns);
});
