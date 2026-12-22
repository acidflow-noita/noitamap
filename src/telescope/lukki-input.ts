import type { GenerationResult, TileLayer } from './telescope-adapter';
import type { StaticTerrainMask } from './static-terrain-mask';

type Region = { width: number; minX: number; minY: number; validChunks: Set<string>; buffer: Uint8Array };
export type LukkiInput = {
  layers: Region[];
  worldSize: number;
  worldCenter: number;
  walls?: Uint8Array;
  saved?: Record<number, string>;
  scenes?: StaticTerrainMask[];
};

// A marker worker needs the jungle and lair grids plus one byte per chunk.
// In particular never clone the layer canvases, material atlas or POI trees.
export function lukkiInput(result: GenerationResult, skip: boolean): LukkiInput | undefined {
  if (skip) return;
  const { worldSize, worldCenter, lukkiPoses: saved } = result;
  if (saved) return { layers: [], worldSize, worldCenter, saved };
  const layers: Region[] = [];
  for (const source of result.tileLayers ?? []) {
    if (!source.biomeName?.startsWith('rainforest') || !source.buffer) continue;
    const { width, minX, minY, validChunks, buffer } = source as TileLayer & Region;
    if (validChunks) layers.push({ width, minX, minY, validChunks, buffer });
  }
  if (!layers.length) return;
  const pixels = result.biomeData?.pixels;
  // The solid rock biome surrounding the lair has no Wang layer.
  const walls = pixels && new Uint8Array(worldSize * 48);
  if (walls) for (let i = 0; i < walls.length; i++) walls[i] = +((pixels[i] & 0xffffff) === 0x3d3d3d);
  return { layers, worldSize, worldCenter, walls };
}

// The engine repeats the integer number of ten-pixel Wang samples. On
// 64-chunk maps the pitch is 32760, eight pixels short of the map width.
export const latticePitch = (width: number) => Math.trunc(width * 512 / 10) * 10;
