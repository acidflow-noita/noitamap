/** The captured Hiidet elevator repeats its one Wang room at the bottom of Hell.
 * Between those rooms only the broadcast Power Plant background is visible. */
export const ELEVATOR_AIR_FLAG = 1 << 12;

export function bottomElevatorColumns(layers: any[], pixels: Uint32Array, width: number): number[] {
  const columns: number[] = [];
  for (const layer of layers) {
    if (layer.biomeName !== "robobase" || !layer.buffer || layer.isFill || layer.validChunks?.size !== 1) continue;
    const [claim] = layer.validChunks as Set<string>;
    const [x, y] = claim.split(",").map(Number);
    if (y === 47 && x >= 0 && x < width && (pixels[y * width + x] & 0xffffff) === 0x4e5267)
      columns.push(x);
  }
  return columns;
}

/** Lower-plane rows 0–46 are world chunk rows 34–80. Row 47 owns the endpoint. */
export function* elevatorInteriorCells(columns: number[], width: number) {
  for (const x of columns)
    for (let y = 0; y < 47; y++) yield y * width + x;
}

/** Apply the same empty footprint to the actual projected lower-world scan positions. */
export function lowerPlaneSpawnInputs<T extends { x: number; y: number }>(
  spawns: T[], columns: number[], width: number, pw: number, shortWorldStride: boolean,
): T[] {
  if (!columns.length) return spawns;
  const pwOffset = pw * (width * 512 - (shortWorldStride ? 8 : 0));
  return spawns.filter(spawn => {
    const y = spawn.y + 24570; // Telescope's vertical spawn stride
    if (y < 34 * 512 || y >= 81 * 512) return true;
    const x = Math.floor((spawn.x + pwOffset + width * 256) / 512);
    return !columns.includes(((x % width) + width) % width);
  });
}
