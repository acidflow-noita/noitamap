import { describe, expect, it } from 'vitest';
import { encodeScenePixelRuns, decodeScenePixelRuns, packMaskedRuns, restoreMaskedRuns } from '../src/telescope/scene-pixel-runs';
import { encodeScenePack, decodeScenePack } from '../src/telescope/scene-pack';

describe('prepared material pixels', () => {
  it.each([Uint8Array, Uint8ClampedArray])('preserves exact bytes and ownership for %s', ArrayType => {
    for (const pixels of [
      new ArrayType(4096).fill(123),
      new ArrayType(Uint8Array.from({ length: 4096 }, (_, i) => (i * 173 + Math.floor(i / 7)) & 255)),
      new ArrayType([12, 34, 56, 0, 255, 255, 255, 255, 0, 0, 66, 255, 128, 1, 0, 2]),
    ]) {
      const before = pixels.slice();
      const record = encodeScenePixelRuns(pixels, pixels.length / 4, 1);
      const output = decodeScenePixelRuns(record);
      expect(output).toEqual(before);
      expect(output).toBeInstanceOf(ArrayType);
      expect(output.buffer).not.toBe(pixels.buffer);
      output.fill(0);
      expect(pixels).toEqual(before);
      expect(decodeScenePixelRuns(record)).toEqual(before);
    }
  });

  it('keeps flat scenes compressed inside the ordinary scene pack until selected', () => {
    const pixels = new Uint8Array(512 * 512 * 4);
    new Uint32Array(pixels.buffer).fill(0xff420000);
    const runs = encodeScenePixelRuns(pixels, 512, 512);
    expect(runs.encoding).toBe('runs');
    expect(runs.bytes.length).toBe(8);
    const pack = encodeScenePack({ version: 1, fullPixels: true,
      data: { room: runs }, spawns: { room: [] } }, 'revision');
    const restored = decodeScenePack(pack.buffer as ArrayBuffer, 'revision');
    expect(restored.data.room.bytes.length).toBe(8);
    expect(decodeScenePixelRuns(restored.data.room)).toEqual(pixels);
  });

  it('handles unaligned views and very short/noisy images without expanding runs', () => {
    const raw = Uint8Array.from({ length: 41 }, (_, i) => i * 3);
    const pixels = raw.subarray(1);
    const record = encodeScenePixelRuns(pixels, 10, 1);
    expect(record.encoding).toBe('rgba');
    expect(decodeScenePixelRuns(record)).toEqual(pixels);
  });

  it.each(['short', 'zero', 'long', 'incomplete', 'encoding', 'dimensions'])('rejects %s corruption', corruption => {
    const record = encodeScenePixelRuns(new Uint8Array(1024).fill(5), 16, 16);
    const words = new DataView(record.bytes.buffer);
    if (corruption === 'short') record.bytes = record.bytes.slice(1);
    else if (corruption === 'zero') words.setUint32(0, 0, true);
    else if (corruption === 'long') words.setUint32(0, 0xffffffff, true);
    else if (corruption === 'incomplete') words.setUint32(0, 2, true);
    else if (corruption === 'encoding') (record as any).encoding = 'unknown';
    else record.width = -1;
    expect(() => decodeScenePixelRuns(record)).toThrow();
  });
});

describe('material palette transport', () => {
  function masked(lengths = [1, 255, 256, 9, 8731]) {
    const width = lengths.reduce((n, length) => n + length, 0);
    const pixels = new Uint32Array(width);
    const bits = new Uint8Array(Math.ceil(width / 8)), airBits = new Uint8Array(bits.length);
    let at = 0;
    for (const [i, n] of lengths.entries()) {
      const flag = i % 3;
      // The authored masks are authoritative, independent of RGB or alpha.
      pixels.fill([0x00010313, 0xffffffff, 0x44231299][flag], at, at + n);
      if (flag) for (let p = at; p < at + n; p++) (flag === 1 ? bits : airBits)[p >> 3] |= 1 << (p & 7);
      at += n;
    }
    return { ...encodeScenePixelRuns(new Uint8Array(pixels.buffer), width, 1), bits, airBits };
  }

  it('reconstructs shared run streams, both mask types and every sub-byte boundary exactly', () => {
    const row = masked(Array.from({ length: 512 }, (_, i) => i % 256 + 1));
    const scenes = { version: 1 as const, fullPixels: true, data: { room: row, copy: row }, spawns: { room: [], copy: [] } };
    const pack = encodeScenePack(scenes, 'palette-1');
    expect(new TextDecoder().decode(pack)).toContain('palette-runs');
    const result = decodeScenePack(pack.buffer as ArrayBuffer, 'palette-1');
    expect(result).toEqual(scenes);
    expect(result.data.room.bytes).toBe(result.data.copy.bytes);
    expect(result.data.room.bits).toBe(result.data.copy.bits);
    expect(result.data.room.airBits).toBe(result.data.copy.airBits);
  });

  it('leaves existing packs and masks that cannot be represented by a palette untouched', () => {
    const row = masked();
    row.bits[2] ^= 4;
    expect(packMaskedRuns(row)).toBeUndefined();
    const scenes = { version: 1 as const, fullPixels: true, data: { room: row }, spawns: { room: [] } };
    const pack = encodeScenePack(scenes, 'legacy');
    expect(new TextDecoder().decode(pack)).not.toContain('palette-runs');
    expect(decodeScenePack(pack.buffer as ArrayBuffer, 'legacy')).toEqual(scenes);
  });

  it('retains authored coverage when the same RGBA color has two meanings', () => {
    const row = masked([8, 8, 8, 8]);
    row.bits[3] = 255;
    expect(packMaskedRuns(row)).toBeUndefined();
  });

  it('restores long runs without truncating the count to 16 bits', () => {
    const row = masked([3, 0x10021, 0x21002]);
    const packed = packMaskedRuns(row)!;
    restoreMaskedRuns({ room: packed });
    expect(packed).toEqual(row);
  });

  it('preserves a full 256-color dictionary and retains runs on overflow', () => {
    for (const colors of [256, 257]) {
      const row = masked(Array.from({ length: colors }, () => 4));
      const words = new DataView(row.bytes.buffer);
      for (let i = 0; i < colors; i++) words.setUint32(i * 8 + 4, i, true);
      const packed = packMaskedRuns(row);
      if (colors === 257) expect(packed).toBeUndefined();
      else {
        restoreMaskedRuns({ room: packed });
        expect(packed).toEqual(row);
      }
    }
  });

  it.each(['short', 'long', 'index', 'flags', 'runs', 'length', 'dimensions'])('rejects corrupted %s before use', damage => {
    const row = packMaskedRuns(masked())!;
    const firstIndex = 5 + 5 * (row.bytes[4] + 1);
    if (damage === 'short') row.bytes = row.bytes.slice(0, -1);
    if (damage === 'long') row.bytes = Uint8Array.from([...row.bytes, 0]);
    if (damage === 'index') row.bytes[firstIndex] = 255;
    if (damage === 'flags') row.bytes[9] = 3;
    if (damage === 'runs') row.bytes.fill(255, 0, 4);
    if (damage === 'length') row.bytes[firstIndex + 5] = 255;
    if (damage === 'dimensions') row.width = Number.MAX_SAFE_INTEGER;
    expect(() => restoreMaskedRuns({ room: row })).toThrow();
  });
});
