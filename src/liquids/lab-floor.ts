// The terrain resolver can cross a biome boundary by up to 42 cells.
// Below the Abandoned Lab, the Regular capture starts dense rock exactly
// on the 512-cell grid. Reconstruct only the strip the lab can reach.
export const LAB_FLOOR_ROWS = 42;
export type LabFloor = { x: number; y: number; chunk: number; sourceY?: number; waterCave?: boolean };

export function labFloors(pixels: Uint32Array, worlds: readonly number[],
  config: Record<string, { color: number }>): LabFloor[] {
  const floors: LabFloor[] = [];
  const width = 70;
  if (pixels.length !== width * 48 || !config.liquidcave || !config.solid_wall) return floors;
  const lab = config.liquidcave.color & 0xffffff, rock = config.solid_wall.color & 0xffffff;
  const cave = config.watercave ? config.watercave.color & 0xffffff : -1;
  for (let chunk = width; chunk < pixels.length; chunk++) {
    if ((pixels[chunk] & 0xffffff) !== rock) continue;
    // The Water Cave uses the same backdrop. Its transparent edge can
    // receive a spill from the neighbouring lab across the chunk corner.
    const above = pixels[chunk - width] & 0xffffff;
    const waterCave = above === cave && chunk % width !== 0 &&
      (pixels[chunk - width - 1] & 0xffffff) === lab;
    if (above !== lab && !waterCave) continue;
    const y = (Math.floor(chunk / width) - 14) * 512;
    // One lab can occupy two vertical chunks. Use its actual upstream
    // row, including the lab next to a Water Cave corner.
    const upstream = chunk - width * 2 - (waterCave ? 1 : 0);
    const sourceY = y - (upstream >= 0 && (pixels[upstream] & 0xffffff) === lab ? 1024 : 512);
    for (const pw of worlds)
      floors.push({ x: (chunk % width - width / 2 + pw * width) * 512, y, chunk, sourceY, waterCave });
  }
  return floors;
}

// Require the actual cave cutout before opening the neighbouring corner.
// Normal lab chunks stay on the baked floor if stamped artwork intervenes.
export function activeLabFloors(floors: readonly LabFloor[], owners: Int16Array,
  masks: readonly { x: number; y: number; width: number; height: number }[]) {
  return floors.filter(({ x, y, chunk, waterCave }) => {
    if (owners[chunk] >= 0 || owners[chunk - 70] < 0) return false;
    if (waterCave) return masks.some(m => m.x === x && m.width === 512 && m.y <= y &&
      m.y + m.height >= y + LAB_FLOOR_ROWS);
    return !masks.some(m => m.x < x + 512 && x < m.x + m.width && m.y < y + LAB_FLOOR_ROWS && y < m.y + m.height);
  });
}
