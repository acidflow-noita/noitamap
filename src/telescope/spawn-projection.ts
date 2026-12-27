import { isCompiledScan } from './scene-corners';
import { worldKernel, type WorldKernel } from './world-kernel';
import { enemyTables, type EnemyPlan } from './enemy-tables';
import { InventoryEnemies, ProjectedMembers } from './projected-members';

type Table = Record<string, readonly { funcName: string; active?: boolean }[]>;
type Packet = { biomes: string[]; rows: Int32Array };
type Biomes = { pixels: Uint32Array; heavenPixels: Uint32Array; hellPixels: Uint32Array };
export type ProjectedSpawns = Packet & {
  indices: Uint32Array; slots: string[]; species?: string[]; compactEnemies?: boolean | 'inventory';
};
const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const used = new WeakSet<WorldKernel>();

/** Identify callbacks that can run in each of the three vertical worlds.
 * The first pass uses the unperturbed pixel position for callback dispatch.
 * Only the fork can resolve a potential edge wobble or a nested scene. */
export function projectSpawns(packet: Packet, data: Biomes, pw: number, short: boolean,
  elevators: readonly number[], full: boolean, blocked: boolean, names: Record<number, string>,
  tables: Table, backgrounds: ReadonlySet<string>, placements?: ReadonlySet<string>, enemies?: EnemyPlan): ProjectedSpawns | undefined {
  const engine = worldKernel();
  if (!engine?.spawn_projection || !littleEndian || !Number.isInteger(pw) || Math.abs(pw) > 512) return;
  const { biomes, rows } = packet;
  const width = short ? 64 : 70;
  const cells = width * 48;
  if (!(rows instanceof Int32Array) || rows.length % 4 || rows.length > 4_000_000 ||
      !Array.isArray(biomes) || !biomes.every(name => typeof name === 'string')) return;
  for (let i = 0; i < rows.length; i += 4) {
    const flag = rows[i];
    if ((flag < 0 ? ~flag : flag) >= biomes.length) return;
  }
  try {
    const byColor = new Map<number, number>(), slots = [''];
    const bands = new Uint8Array(cells * 3);
    let at = 0;
    for (const plane of [data.pixels, data.heavenPixels, data.hellPixels]) {
      if (plane?.length !== cells) return;
      for (let i = 0; i < cells; i++) {
        const color = plane[i] & 0xffffff;
        let code = byColor.get(color);
        if (code === undefined) {
          const name = names[color];
          code = name && tables[name]?.length ? slots.push(name) - 1 : 0;
          if (code > 255) return;
          byColor.set(color, code);
        }
        bands[at++] = code;
      }
    }
    const shift = pw * (width * 512 - (short ? 8 : 0));
    const fixed = rows.byteLength + bands.byteLength;
    const compiled = full && !short && isCompiledScan(data);
    const plan = enemies && Number.isSafeInteger(enemies.seed) && Number.isSafeInteger(enemies.ng)
      ? enemyTables(enemies.lists, enemies.ng, compiled) : undefined;
    const bytes = fixed + width + slots.length * 256;
    const ptr = engine.input_ptr(bytes + (plan?.bytes.length ?? 0));
    if (!ptr || ptr % 4) return;
    const memory = engine.memory.buffer;
    if (plan) new Uint8Array(memory, ptr + bytes, plan.bytes.length).set(plan.bytes);
    new Int32Array(memory, ptr, rows.length).set(rows);
    new Uint8Array(memory, ptr + rows.byteLength, bands.byteLength).set(bands);
    const active = new Uint8Array(memory, ptr + fixed, width + slots.length * 256);
    active.fill(0);
    for (const i of elevators) if (i >= 0 && i < width) active[i] = 1;
    // Read the current configuration every time. In the full-pixel fork,
    // background sprites can run even when a marker is inactive.
    for (let b = 1; b < slots.length; b++) {
      const table = tables[slots[b]];
      if (table.length > 256) return;
      for (let j = 0; j < table.length; j++) {
        const row = table[j];
        if (row && compiled && (slots[b] === 'the_sky' || slots[b] === 'the_end')) {
          // Both vertical biomes disable these callbacks. The ordinary
          // big-enemy callback returns immediately without a big list.
          const fn = row.funcName;
          if (fn === 'spawn_heart' || fn === 'spawn_wands' || fn === 'spawn_potions' || fn === 'spawn_potion_altar') continue;
          if (enemies && fn === 'spawn_big_enemies' && !enemies.lists[slots[b]]?.big) continue;
        }
        // The compile worker consumes only POIs and pixel scenes.
        // Background-only callbacks have private coordinate seeds. Keep
        // every callback that may also produce a placement.
        if (row && ((!compiled && backgrounds.has(row.funcName)) ||
            (row.active !== false && (!placements || placements.has(row.funcName))))) {
          const id = plan && row.active !== false && !backgrounds.has(row.funcName)
            ? plan.handlers.get(slots[b] + '/' + row.funcName) : undefined;
          active[width + 256 * b + j] = id ?? 1;
        }
      }
    }
    const flags = (full ? 1 : 0) | (blocked ? 2 : 0) | (plan ? 4 : 0);
    const seed = enemies ? (enemies.seed + enemies.ng) >>> 0 : 0;
    if (!engine.spawn_projection(width, rows.length / 4, shift, flags, slots.length, seed)) return;
    const offset = engine.output_ptr(), length = engine.output_len();
    if (!offset || offset % 4 || length % 4 || length < 12 || length > 12 + 3 * rows.length * (plan ? 18 : 1)) return;
    const indices = new Uint32Array(engine.memory.buffer, offset, length / 4).slice();
    if (indices[0] < 3 || indices[1] < indices[0] || indices[2] !== indices.length || indices[2] < indices[1]) return;
    if (!used.has(engine)) {
      used.add(engine);
      performance.mark?.('noitamap.worldgen.projected');
    }
    return { biomes, rows, indices, slots, species: plan?.names };
  } catch {
    // The original, transferable row packet is still available to JS.
    return;
  }
}

type Site = {
  sourceBiome: string; x: number; y: number; spawnFunctionIndex: number;
  openPath?: true; fromPixelScene: false; callback: string; direct: boolean;
  enemies?: { type: 'enemies'; x: number; y: number; biome: string;
    items: ProjectedMembers | { type: 'entity'; entity: string; x: number; y: number }[] };
};

/** The visitor consumes a site synchronously and never retains its row. */
export function visitProjection(projection: ProjectedSpawns, plane: number, shiftX: number,
  shiftY: number, visit: (row: Site) => void, emit?: (row: InventoryEnemies) => void) {
  const { rows, biomes, indices, slots } = projection;
  const jitter = new Float32Array(indices.buffer, indices.byteOffset, indices.length);
  const site: Site = { sourceBiome: '', x: 0, y: 0, spawnFunctionIndex: 0,
    openPath: undefined, fromPixelScene: false, callback: '', direct: false };
  const begin = plane < 0 ? 3 : indices[plane], end = indices[plane + 1];
  for (let p = begin; p < end; p++) {
    const tag = indices[p], i = ((tag & 0x7fffffff) >>> 9) * 4, flag = rows[i];
    // Only the native direct bit proves the callback biome and the final
    // biome agree. Wobbling edge probes and all ordinary callers still visit
    // the scanner, which owns their remaps and scene recursion.
    if (emit && projection.compactEnemies === 'inventory' && (tag & 0x80000000) && (tag & 1)) {
      const word = indices[p + 1], count = word >>> 16;
      const source = biomes[flag < 0 ? ~flag : flag], biome = slots[(tag >>> 1) & 255];
      const entity = projection.species?.[word & 65535];
      if (typeof source === 'string' && typeof biome === 'string' && biome &&
          typeof entity === 'string' && count > 0 && count <= 16 && p + count + 1 < end) {
        const x = rows[i + 1] + shiftX, y = rows[i + 2] + shiftY;
        const row = new InventoryEnemies(entity, count, jitter, p + 2, x, y, biome);
        if (source !== biome) { row.originalBiome = source; row.originalX = x; row.originalY = y; }
        emit(row);
        p += count + 1;
        continue;
      }
    }
    site.sourceBiome = biomes[flag < 0 ? ~flag : flag];
    site.x = rows[i + 1] + shiftX;
    site.y = rows[i + 2] + shiftY;
    site.spawnFunctionIndex = rows[i + 3];
    site.openPath = flag < 0 ? true : undefined;
    site.callback = slots[(tag >>> 1) & 255];
    site.direct = (tag & 1) !== 0;
    site.enemies = undefined;
    if (tag & 0x80000000) {
      const word = indices[++p], count = word >>> 16;
      const entity = projection.species![word & 65535];
      const members = new ProjectedMembers(entity, count, jitter, p + 1);
      p += count;
      const items = projection.compactEnemies ? members : members.expand(site.x, site.y);
      site.enemies = { type: 'enemies', items, x: site.x, y: site.y, biome: site.callback };
    }
    visit(site);
  }
}
