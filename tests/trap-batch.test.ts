import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { instantiateWorldKernel, type WorldKernel } from '../src/telescope/world-kernel';
import { trapCoverage, trapLattice } from '../src/telescope/trap-coverage';
import { batchTrapMounts, type TrapStamp } from '../src/telescope/trap-batch';
import { placeTrapMounts, prepareTrapMounts } from '../src/telescope/trap-mounts';
import { MarkerStream } from '../src/telescope/marker-member';
import type { MarkerItem, AtlasEntry } from '../src/telescope/marker-projection';
import { GENERATOR_CONFIG } from 'noita-telescope-full-pixels/generator_config.js';
import { computeMaterialNoiseDensity, engineBiomeForColor, selectComponentForCell }
  from 'noita-telescope-full-pixels/engine_resolve/band_select.js';
import data from '../src/data/atlas.json';

const atlas: Record<string, AtlasEntry> = data;
const kernel = instantiateWorldKernel(Uint8Array.from(readFileSync('src/telescope/worldgen.wasm')).buffer);
const names = Object.keys(atlas).filter(k => atlas[k].trap);
const biomes = ['crypt', 'pyramid', 'wizardcave', 'the_sky', 'the_end'];

// Two adjacent chunks in each direction. Include blank/trigger votes,
// density ramps, each edge sampler, wood, water and static terrain.
function input(worldSize: number) {
  const width = 102, buffer = new Uint8Array(width * (width + 4) * 3);
  const colors = [0, 0, 0xff8000, 0x979797, 0xffffff, 0x786c42, 0x9e8438, 0x646c58, 0x4c4356,
    0x413f24, 0x2f554c, 0xaf8040, 0x787a55, 0x9b4a3f, 0x402060];
  for (let i = 0; i < width * width; i++) {
    const c = colors[(i % width + 5 * Math.floor(i / width)) % colors.length];
    buffer.set([c >> 16, c >> 8 & 255, c & 255], (4 * width + i) * 3);
  }
  return { worldSize, layers: [{ minX: 0, minY: 0, width, biomeName: 'crypt', buffer,
    validChunks: new Set(['0,0','1,0','0,1','1,1']) }] };
}

it.each([64,70])('matches the reference pixel-by-pixel on all five trap biomes (%i columns)', async width => {
  const grid = input(width), read = trapLattice(grid), clear = trapCoverage(grid, read);
  const stamps: TrapStamp[] = [];
  for (const biome of biomes) for (const pw of [-1, 0, 1]) for (let i = 0; i < 32; i++) {
    const side = biome === 'the_end' ? 1 : biome === 'the_sky' ? -1 : 0;
    const left = pw * Math.floor(width * 512 / 10) * 10 - width * 256 + 75 + (i * 89 % 830);
    const top = side * 24570 - 7168 + 80 + (i * 179 % 837);
    const [encoded, accent] = atlas[names[i % names.length]].trap!;
    const mask = Uint8Array.from(atob(encoded as string), c => c.charCodeAt(0));
    stamps.push({ biome, left, top, mask, accent: Number(accent) });
  }
  const api = await kernel;
  const call = vi.fn(api.trap_mounts!);
  batchTrapMounts(grid, stamps, read, { ...api, trap_mounts: call });
  expect(call).toHaveBeenCalledTimes(biomes.length);
  // Later calls must not invalidate earlier stencils.
  api.input_ptr(4096);
  for (const { left, top, mask, accent, materials, biome } of stamps) {
    const bands = engineBiomeForColor(GENERATOR_CONFIG[biome].color);
    expect(materials).toHaveLength(400);
    for (let p = 0; p < 400; p++) {
      const x = left + p % 20, y = top + Math.floor(p / 20);
      const paints = (mask[p >> 3] & (1 << (p & 7))) && clear(x, y, biome);
      const id = !paints ? 0 : p === accent ? 512 :
        Math.max(0, selectComponentForCell(bands, x, y, computeMaterialNoiseDensity(x, y, 1)));
      if (id !== materials![p]) throw Error(biome + ' at ' + [x,y] + ': ' + materials![p] + ' != ' + id);
    }
  }
});

it('preserves drawing order and room overrides if a kernel rejects the batch or is unavailable', async () => {
  const jobs: MarkerItem[] = names.map((key, i) => {
    const x = -17920 + 100 + i * 20, y = -7168 + 170, biome = biomes[i % 3];
    return { pw: 0, osdX: x, osdY: y, spriteKey: key, w: 20, h: 20, poi: { type: 'entity', x, y, biome } };
  });
  const grid = input(70);
  const rooms = [{ x: jobs[0].osdX - 12, y: jobs[0].osdY - 10, width: 20, height: 20,
    bits: new Uint8Array(50), airBits: new Uint8Array(50).fill(255) }];
  const run = async (api: WorldKernel) => {
    const markers = structuredClone(jobs);
    await placeTrapMounts({ grid }, rooms, atlas, markers, undefined, api);
    return markers.map(item => Array.isArray(item.spriteKey) ?
      [item.spriteKey[0], ...item.spriteKey.mount!] : item.spriteKey);
  };
  const ref = await run({} as WorldKernel);
  const api = await kernel;
  expect(await run(api)).toEqual(ref);
  const reject = vi.fn(() => 0);
  expect(await run({ ...api, trap_mounts: reject })).toEqual(ref);
  expect(reject).toHaveBeenCalled();
});

it('declines malformed inputs and leaves transitions to the scalar resolver', async () => {
  const api = await kernel;
  api.input_ptr(16);
  expect(api.trap_mounts!(17920, 1, 1)).toBe(0);
  expect(api.trap_mounts!(17920, 0, 1)).toBe(0);
  expect(api.trap_mounts!(17920, 1, 8193)).toBe(0);
  const grid = { ...input(70), pixels: new Uint32Array(70 * 48).fill(GENERATOR_CONFIG.crypt.color) };
  grid.pixels[1] = GENERATOR_CONFIG.wizardcave.color;
  const stamp: TrapStamp = { left: 500 - 17920, top: -7000, mask: new Uint8Array(50), biome: 'crypt', accent: 0 };
  batchTrapMounts(grid, [stamp], trapLattice(grid), api);
  expect(stamp.materials).toBeUndefined();
});

it('publishes the same packed rows if a room mask arrives after native placement', async () => {
  const groups: [string, number][] = [['0,0', 2]];
  const roots = [148, 205].map(dx => ({ type: 'enemies', biome: 'crypt', x: dx - 17920, y: -7010,
    items: [{ type: 'entity', entity: 'arrowtrap_right', x: dx - 17920, y: -7010 }] }));
  const stream = new MarkerStream(atlas, groups, false);
  await stream.project(roots, '0,0', 0, 35, 0, 0);
  const grid = input(70);
  const api = await kernel;
  const prepared = prepareTrapMounts(grid, atlas, stream.positionView(), stream.trapRows, api);
  expect(prepared.jobs.length).toBe(2);
  expect(prepared.jobs.every(job => job.materials?.length === 400)).toBe(true);
  const packed = stream.records.finish(groups, stream.index());
  const reference = structuredClone(packed);
  // Fill and then overwrite the first site so the final stamp must win.
  const region = { x: roots[0].x - 15, y: roots[0].y - 10, width: 20, height: 20 };
  const rooms = [{ ...region, bits: new Uint8Array(50), airBits: new Uint8Array(50).fill(255) },
    { ...region, bits: new Uint8Array(50).fill(255) }];
  // Another Wasm job can reuse the worker's memory while the UI loads masks.
  new Uint8Array(api.memory.buffer, api.output_ptr(), api.output_len()).fill(0);
  await placeTrapMounts({ grid }, rooms, atlas, packed, stream.trapRows, api, prepared);
  await placeTrapMounts({ grid }, rooms, atlas, reference, stream.trapRows, {} as WorldKernel);
  expect(packed.references).toEqual(reference.references);
  expect(packed.coordinates).toEqual(reference.coordinates);
  const mounts = (keys: typeof packed.sprites) => keys.map(key =>
    typeof key === 'string' ? key : [key[0], ...key.mount!]);
  expect(mounts(packed.sprites)).toEqual(mounts(reference.sprites));
  expect(packed.sprites[packed.references[4]]).toBe('enemy:arrowtrap_right');
});
