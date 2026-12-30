import { describe, expect, it, vi } from 'vitest';
vi.mock('noita-telescope-full-pixels/engine_resolve/engine_data.js', () => ({ MATERIAL_NAMES_BY_ID: [] }));
import { packLiquidSurfaces } from '../src/telescope/gpu-liquid-surfaces';
import { LIQUID_SURFACE_REACH } from '../src/telescope/liquid-surfaces';
import { retryPlan, stackedEdgeChunk } from '../src/telescope/terrain-retry-field';

describe('terrain retry support field', () => {
  function empty(columns = 70) {
    return {
      columns, chunks: new Uint16Array(columns * 48),
      liquidRow: 0, tableWidth: 512, table: new Float32Array(512 * 4), maxSize: 16384,
    };
  }

  it('keeps both original layers and resolves ordered neighbours across the seam', () => {
    const w = 64, cells = w * 48;
    const a = new Uint8Array(cells * 4), b = new Uint8Array(a.length).fill(251);
    const engine = new Uint16Array(cells);
    // At (0,1), northeast prefers north, and west wraps around to 63.
    a.set([0, 1, 0, 4], 0);
    a.set([2, 0, 0, 0], (w + 1) * 4);
    a.set([0, 0, 3, 2], (2 * w - 1) * 4);
    engine[0] = engine[2 * w - 1] = 1024;
    const { height, chunk } = stackedEdgeChunk(a, b, w, 0, engine);
    expect(height).toBe(146);
    expect(chunk.subarray(0, a.length)).toEqual(a);
    expect(chunk.subarray(a.length, a.length * 2)).toEqual(b);
    const start = 98 * w * 4;
    // Bits in row order NW,N,NE,W,E,SW,S,SE. North blocks overlay
    // noise and the western exception suppresses each western direction.
    expect([...chunk.subarray(start, start + 3)]).toEqual([0x2f, 0x90, 0x29]);
    const repeated = stackedEdgeChunk(b, b, w, 1, new Uint16Array(cells));
    expect(repeated.chunk.subarray(a.length * 2).some(Boolean)).toBe(false);
  });

  it('rejects unsuitable layouts before creating a target', () => {
    const source = empty();
    expect(retryPlan(source).height).toBe(1);
    expect(() => retryPlan({ ...source, maxSize: 2048 })).toThrow();
    expect(() => retryPlan({ ...source, tableWidth: 1024 })).toThrow();
    expect(() => retryPlan({ ...source, columns: 65 })).toThrow();
    expect(() => retryPlan({ ...source, liquidRow: 500 })).toThrow();
    source.chunks[4] = 397;
    expect(() => retryPlan(source)).toThrow();
    source.chunks.fill(397, 70, 70 * 47);
    source.chunks[4] = 0;
    expect(() => retryPlan(source)).toThrow();
  });

  for (const width of [70, 64]) {
    it('keeps the absolute support for all five horizontal worlds at ' + width + ' columns', () => {
      const source = empty(width);
      const world = width * 512;
      const mine = width * 14 + width - 1;
      source.chunks[mine] = 397 | 1024;
      const field = retryPlan(source);
      expect(field.liquidStart >>> 31).toBe(0);
      expect(field.batches.map(p => p.length)).toEqual([0, 35, 0]);
      for (let pw = -2; pw <= 2; pw++) {
        const start = 7 * (pw + 2);
        const [x, y, w, h, ox, oy, target] = field.batches[1].subarray(start, start + 7);
        expect([x, y, w, h, target]).toEqual([512 * (pw + 2), 1, 512, 512, 0]);
        for (const column of [1, 41, 42, 470, 471, 510]) for (const neighbor of [-1, 0, 1]) {
          expect(ox + x + column + neighbor).toBe((width / 2 - 1) * 512 + pw * world + column + neighbor);
          expect(oy + y + 510 + 1).toBe(511);
        }
      }
    });

    it('looks up wrapped pools only on planes owning both source and support at ' + width + ' columns', () => {
      const source = empty(width);
      const half = width * 256;
      const owners = [-1, 0, 1].map(() => new Int16Array(width * 48));
      owners[1].fill(-1, width * 15, width * 16);
      owners[2].fill(-1, width * 15, width * 16);
      const packed = packLiquidSurfaces({width:512, height:175, data:new Float32Array(512 * 175 * 4)},
        [{ left: -half - 4, right: -half + 12, y: 509, sourceY: 510, material: 56 }], owners, width, 16384);
      const field = retryPlan({...source, liquidRow:packed.liquidRow, table:packed.data});
      // The main donor is at 516 in the excluded row. Hell's 2,457-row
      // lattice puts it at 510 within the preceding physical chunk.
      expect(field.batches[1]).toHaveLength(0);
      for (const plane of [-1, 1] as const) {
        const records = field.batches[plane + 1];
        expect(records.length).toBeGreaterThan(0);
        const seen = new Set<number>();
        for (let k = 0; k < records.length; k += 7) {
          const [x, y, w, h, ox, oy, target] = records.subarray(k, k + 7);
          expect([h, target]).toEqual([1, 56]);
          expect(w === 4 || w === 12).toBe(true);
          expect(oy + y).toBe(510 + LIQUID_SURFACE_REACH + plane * 24570);
          seen.add(x + ox);
        }
        const expected = new Set<number>();
        for (let pw = -2; pw <= 2; pw++) {
          expected.add(-half + pw * 2 * half);
          expected.add(half - 4 + pw * 2 * half);
        }
        expect(seen).toEqual(expected);
      }
    });
  }
});
