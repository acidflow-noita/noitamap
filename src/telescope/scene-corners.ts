type Biomes = { pixels: Uint32Array; heavenPixels: Uint32Array; hellPixels: Uint32Array };
const compiledMaps = new WeakSet<Biomes>();

/** A PW worker receives a private clone for each scan. Only the full Regular
 * compiler consumes POIs and scenes without using Telescope's sprite list. */
export function markCompiledScan(data: Biomes) {
  if (data.pixels?.length === 70 * 48 && data.heavenPixels?.length === 70 * 48 &&
    data.hellPixels?.length === 70 * 48) compiledMaps.add(data);
}

export function isCompiledScan(data: Biomes) { return compiledMaps.has(data); }

/** The scene bounds check uses the wrapped biome row. This differs from
 * the clamped Wang spawn gate. Return undefined for all ambiguous probes. */
export function uniformSceneCorner(data: Biomes, x: number, y: number,
  names: Record<number, string>): string | null | undefined {
  if (x !== (x | 0) || y !== (y | 0)) return;
  const band = y < -7168 ? data.heavenPixels : y >= 17408 ? data.hellPixels : data.pixels;
  const cx = (((x >> 9) + 35) % 70 + 70) % 70;
  const cy = (((y >> 9) + 14) % 48 + 48) % 48;
  const color = band[70 * cy + cx] & 0xffffff;
  const tx = x & 511, ty = y & 511;
  if (tx < 42 || tx > 470 || ty < 42 || ty > 470) {
    // With no differing neighbour the original lookup explicitly cancels
    // the wobble. Include the diagonal, and wrap only the horizontal axis.
    const nx = tx < 42 ? (cx + 69) % 70 : tx > 470 ? (cx + 1) % 70 : cx;
    const ny = ty < 42 ? Math.max(0, cy - 1) : ty > 470 ? Math.min(47, cy + 1) : cy;
    if ((band[70 * cy + nx] & 0xffffff) !== color ||
        (band[70 * ny + cx] & 0xffffff) !== color ||
        (band[70 * ny + nx] & 0xffffff) !== color) return;
  }
  return names[color] || null;
}
