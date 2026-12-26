/**
 * Adapted from noita-telescope-vm/js/engine_resolve/bitmap_caves.js.
 * MIT, copyright 2026 Lymm. See ../edge-permutation.ts for the notice.
 */

function structure(templated: boolean, countMin: number, countMax: number, aabbMinY: number, aabbMaxY: number,
  strengthMin: number, strengthMax: number) {
  return { templated, countMin, countMax, aabbMinY, aabbMaxY, aabbMinX: 5, aabbMaxX: 507, strengthMin, strengthMax };
}

function ground(pyramid: boolean) {
  return [
    structure(false, pyramid ? 2 : 0, pyramid ? 5 : 3, -8, 2, 0, .65),
    structure(false, pyramid ? 5 : 0, pyramid ? 8 : 5, -8, 2, 0, .40),
    structure(false, 0, 3, 0, 15, 1.15, 1.85),
    structure(false, 0, 4, 0, 15, .5, 2.85),
    structure(false, 0, 3, 0, 25, .15, 2.15),
    structure(false, 0, 4, 0, 35, .55, 1.85),
  ];
}

function hills(winter: boolean) {
  const structures = [
    structure(true, 5, 12, 0, 20, .55, 2.15),
    structure(false, 0, 4, 0, 20, 1.45, 1.55),
    structure(false, 0, 3, 0, 5, 1.45, 1.55),
  ];
  if (!winter) structures.push(structure(true, 3, 3, 0, 5, 1.45, 1.55));
  return {
    sizeX: 512, sizeY: 256, doBeginningPaths: true, doBeginningDown: true,
    caveCount: [50, 100], surfaceCaves: [7, 12], caveStrength: [.2, 1],
    caveChilds: [0, 2], surfaceCaveChilds: [2, 7],
    mountainCount: [0, 15], mountainSize: [1, 10],
    blobCount: [20, 55], blobStrength: [1.5, 3], blobRadius: [1, 10],
    structures: [...structures, ...ground(false)],
  };
}

function sand(pyramid: boolean) {
  return {
    sizeX: 512, sizeY: 256, doBeginningPaths: true,
    caveCount: [10, 30], surfaceCaves: [1, 3], caveStrength: [.2, 1],
    caveChilds: [0, 2], surfaceCaveChilds: [0, 4],
    mountainCount: [0, pyramid ? 0 : 3], mountainSize: [1, 5],
    blobCount: [5, 15], blobStrength: [1, 3], blobRadius: [1, 10],
    ...(pyramid && { structures: ground(true) }),
  };
}

export type CaveSettings = ReturnType<typeof hills> | ReturnType<typeof sand>;
export const CAVES_SETUP: Record<string, CaveSettings> = {
  _EMPTY_: hills(false),
  $biome_winter: hills(true),
  $biome_desert: sand(false),
  $biome_pyramid: sand(true),
};
