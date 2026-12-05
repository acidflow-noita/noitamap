import data from './weather-entrance-materials.json';
import type { RainTerrain } from './weather-particles';

const worlds: Record<string, Record<string, string>> = data.worlds;
export const capturedWeatherCell = 0x8000;
let samples: { material: number; original: number; current: number }[] | undefined;

/** Packed ARGB from the original Noita texel and the same pixel in this capture. */
export function capturedWeatherSample(cell: number) {
  if (!(cell & capturedWeatherCell)) return;
  samples ??= data.samples.map(([material, original, current]) => ({
    material, original: (0xff000000 | original) >>> 0, current: (0xff000000 | current) >>> 0
  }));
  return samples[(cell & 0x7fff) - 1];
}

/** The regular capture's mountain entrance is an authored 512 px material scene.
 * Decode only this 64 px contact tile, in the same format as WeatherSurface. */
export function capturedEntranceTile(map: RainTerrain, x: number, y: number): Uint16Array | undefined {
  if (map.capture !== 'regular' || map.width !== data.width || y < -512 || y >= 0) return;
  const chunk = Math.floor(x / 512);
  if (chunk % map.width !== 0 || (map.pixels[13 * map.width + map.width / 2] & 0xffffff) !== data.biome) return;
  const tx = Math.floor((x - chunk * 512) / 64), ty = Math.floor((y + 512) / 64);
  const packed = worlds[chunk / map.width]?.[8 * ty + tx];
  if (!packed) return;
  const bytes = atob(packed), cells = new Uint16Array(64 * 64);
  for (let i = 0; i < bytes.length; i += 5) {
    const start = bytes.charCodeAt(i) | (bytes.charCodeAt(i + 1) << 8);
    const count = bytes.charCodeAt(i + 2);
    const sample = bytes.charCodeAt(i + 3) | (bytes.charCodeAt(i + 4) << 8);
    cells.fill(capturedWeatherCell | sample, start, start + count);
  }
  return cells;
}
