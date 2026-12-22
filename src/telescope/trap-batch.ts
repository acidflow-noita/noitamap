import { PERM_CLASSIC, PERM_CUSTOM } from 'noita-telescope-full-pixels/engine_resolve/engine_data.js';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { bandTable } from './scene-bands';
import type { TrapCoverageInput } from './trap-coverage-input';
import type { WorldKernel } from './world-kernel';

export interface TrapStamp {
  left: number;
  top: number;
  biome: string;
  mask: Uint8Array;
  accent: number;
  materials?: Uint16Array;
}

type Batch = { table: NonNullable<ReturnType<typeof bandTable>>; stamps: TrapStamp[] };
const littleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

// A displaced lookup reaches up to 42px beyond the physical chunk. Keep
// biome transitions on the full resolver, including the differing pitches
// for physical chunks and the Wang lattice in 64-chunk worlds.
function interior({ left, top, biome }: TrapStamp, { worldSize: w, pixels }: TrapCoverageInput) {
  if (!pixels) return true;
  const color = GENERATOR_CONFIG[biome]?.color & 0xffffff;
  const x = left + w * 256, y = top + 7168;
  const row = (n: number) => Math.max(0, Math.min(47, n >> 9));
  for (let j = row(y - 42); j <= row(y + 19 + 42); j++) {
    for (let i = (x - 42) >> 9; i <= (x + 19 + 42) >> 9; i++) {
      if ((pixels[((i % w + w) % w) + w * j] & 0xffffff) !== color) return false;
    }
  }
  return true;
}

/** Copy the 7x7 neighbourhood of each 20px stencil into a single input
 * per band table. Never retain a view into the kernel across another job.
 * Unhandled stamps use the same fallback as browsers without WebAssembly. */
export function batchTrapMounts(grid: TrapCoverageInput, stamps: TrapStamp[],
  read: (x: number, y: number) => number, engine?: WorldKernel) {
  if (!littleEndian || !engine?.trap_mounts || !stamps.length) return;
  const batches = new Map<string, Batch[]>();
  const center = grid.worldSize * 256;
  for (const stamp of stamps) {
    const { left, top, biome, mask } = stamp;
    if (mask.length !== 50 || !Number.isInteger(left) || !Number.isInteger(top) ||
        Math.abs(left) > 500000 || Math.abs(top) > 500000 || !interior(stamp, grid)) continue;
    let groups = batches.get(biome);
    if (!groups) batches.set(biome, groups = []);
    let group = groups.find(({ table }) => top >= table.first && top <= table.last);
    if (!group) {
      const table = bandTable(biome, top, 20);
      if (!table) continue;
      groups.push(group = { table, stamps: [] });
    }
    group.stamps.push(stamp);
  }
  for (const groups of batches.values()) for (const { table, stamps } of groups) {
    if (stamps.length > 8192) continue;
    const start = 512 + table.bytes.length, length = start + stamps.length * 256;
    const ptr = engine.input_ptr(length);
    if (!ptr || ptr % 4) continue;
    const bytes = new Uint8Array(engine.memory.buffer, ptr, length);
    const words = new Int32Array(bytes.buffer, ptr, length / 4);
    bytes.set(PERM_CLASSIC);
    bytes.set(PERM_CUSTOM, 256);
    bytes.set(table.bytes, 512);
    let p = start;
    for (const { left, top, mask, accent } of stamps) {
      words[p >> 2] = left;
      words[(p >> 2) + 1] = top;
      words[(p >> 2) + 2] = accent;
      bytes.set(mask, p + 10);
      let k = (p + 60) >> 2;
      const x = Math.floor((left + center + 5) / 10) - 2, y = Math.floor((top + 7168 + 5) / 10) - 2;
      for (let j = y; j < y + 7; j++) for (let i = x; i < x + 7; i++) words[k++] = read(i, j);
      p += 256;
    }
    if (!engine.trap_mounts(center, table.count, stamps.length)) continue;
    const out = engine.output_ptr();
    if (!out || out % 2 || engine.output_len() !== stamps.length * 800) continue;
    const cells = new Uint16Array(engine.memory.buffer, out, stamps.length * 400).slice();
    for (let i = 0; i < stamps.length; i++) stamps[i].materials = cells.subarray(400 * i, 400 * (i + 1));
  }
}
