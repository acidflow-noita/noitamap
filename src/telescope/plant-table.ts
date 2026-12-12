export const PLANT_ROW_SHIFT = 8;

export interface PlantChunk {
  cell: number;
  worlds: { pw: number; points: { x: number; y: number }[] }[];
}

interface EngineTable {
  width: number; height: number; data: Float32Array; liquidRow: number; bytes: number;
}

/** Reserve one 512-texel row per occupied physical chunk. Absolute X
 * affects both the terrain and the RNG, so a repeated layout cannot share
 * root positions. Keep the final Wang material-parameter row last. */
export function insertPlantRows(table: EngineTable, chunks: PlantChunk[],
  material: number, limit: number) {
  if (!chunks.length) return;
  const stride = table.width * 4;
  const first = table.height - 1;
  const extra = chunks.length;
  if (table.width !== 512 || table.height + extra > limit || material < 1)
    throw new Error('Invalid Pyramid vegetation table');
  const data = new Float32Array(table.data.length + extra * stride);
  data.set(table.data.subarray(0, first * stride));
  data.set(table.data.subarray(first * stride), (first + extra) * stride);
  let next = first;
  for (const { cell, worlds } of chunks) {
    // The low byte belongs to liquid ownership and reach. The row index
    // occupies the upper bits, still exactly representable in float32.
    data[table.liquidRow * stride + cell * 4 + 2] += next << PLANT_ROW_SHIFT;
    for (const { pw, points } of worlds) {
      if (!Number.isInteger(pw) || Math.abs(pw) > 2) throw new Error('Invalid Pyramid world');
      for (const { x, y } of points) {
        // Store Y+1 (zero means absent). Each of the first three lanes
        // holds two 10-bit slots for opposite directions at the same distance.
        const index = next * stride + (x & 511) * 4;
        data[index + Math.abs(pw)] += ((y & 511) + 1) << (pw > 0 ? 10 : 0);
        data[index + 3] = material;
      }
    }
    next++;
  }
  table.height += extra;
  table.bytes += extra * stride * Float32Array.BYTES_PER_ELEMENT;
  table.data = data;
}
