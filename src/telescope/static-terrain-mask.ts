import Flatbush from "flatbush";

export interface StaticTerrainMask {
  x: number;
  y: number;
  width: number;
  height: number;
  /** One bit per authored material/force-air pixel. Transparent PNG pixels do
   * NOT reserve the scene's entire bounding rectangle. */
  bits: Uint8Array;
  /** FORCE AIR removes generated cells but still reveals the biome backdrop. */
  airBits?: Uint8Array;
}
function packSceneRange(
  pixels: Uint8Array | Uint8ClampedArray, first: number, end: number,
  material: Uint8Array | undefined, air: Uint8Array | undefined,
  writesMaterial?: (rgb: number) => boolean,
): void {
  for (let p = first; p < end; p++) {
    const i = p * 4;
    if (!pixels[i + 3]) continue;
    const rgb = pixels[i] << 16 | pixels[i + 1] << 8 | pixels[i + 2];
    if (rgb === 66) {
      if (air) air[p >> 3] |= 1 << (p & 7);
    } else if (material && rgb && (!writesMaterial || writesMaterial(rgb))) {
      material[p >> 3] |= 1 << (p & 7);
    }
  }
}

export function staticSceneBits(data: Uint8Array | Uint8ClampedArray, forceAir = false, writesMaterial?: (rgb: number) => boolean): Uint8Array {
  const count = data.length >>> 2, bits = new Uint8Array(Math.ceil(count / 8));
  if (!forceAir || !writesMaterial || writesMaterial(66))
    packSceneRange(data, 0, count, forceAir ? undefined : bits, forceAir ? bits : undefined, writesMaterial);
  return bits;
}

/** Pack both masks in a single scan. Large captured mountain images must
 * give input and painting time even on the first load after a cache update. */
export async function prepareStaticSceneBits(
  pixels: Uint8Array, writesMaterial: ((rgb: number) => boolean) | undefined,
  checkpoint: () => Promise<void> | undefined,
): Promise<{ bits: Uint8Array; airBits: Uint8Array }> {
  const count = pixels.length >>> 2;
  const bits = new Uint8Array(Math.ceil(count / 8)), airBits = new Uint8Array(bits.length);
  for (let first = 0; first < count; first += 32768) {
    const pause = checkpoint();
    if (pause) await pause;
    const end = Math.min(count, first + 32768);
    packSceneRange(pixels, first, end, bits, airBits, writesMaterial);
  }
  return { bits, airBits };
}

/** Keep authored static scene pixels in the base map, including the part of
 * altar_top that extends 40px ABOVE its biome-map chunk. No repaint and no
 * rectangular crop of the neighboring dynamic biome. */
export function createStaticTerrainMask(masks: StaticTerrainMask[] = []) {
  const index = masks.length ? new Flatbush(masks.length) : null;
  for (const m of masks) index!.add(m.x, m.y, m.x + m.width, m.y + m.height);
  index?.finish();
  const owns = (m: StaticTerrainMask, x: number, y: number, air = false) => {
    const px = x - m.x,
      py = y - m.y;
    if (px < 0 || py < 0 || px >= m.width || py >= m.height) return false;
    const p = py * m.width + px;
    return !!(
      (air ? (m.airBits?.[p >> 3] ?? 0) : m.bits[p >> 3]) &
      (1 << (p & 7))
    );
  };
  return {
    at(x: number, y: number) {
      return (index?.search(x, y, x, y) ?? []).some((id) =>
        owns(masks[id], x, y),
      );
    },
    clear(
      pixels: Uint8ClampedArray,
      x: number,
      y: number,
      w: number,
      h: number,
      air: boolean | "both" = false,
    ) {
      // Border and decal passes erase both planes. The ordinary terrain
      // compositor still draws its backdrop between the two erasures.
      const rgba = (pixels.byteOffset | pixels.byteLength) & 3
        ? undefined : new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
      for (const id of index?.search(x, y, x + w, y + h) ?? []) {
        const m = masks[id];
        const bits = air === true ? m.airBits : m.bits;
        if (!bits) continue;
        const extra = air === "both" ? m.airBits : undefined;
        const left = Math.max(x, m.x), right = Math.min(x + w, m.x + m.width);
        const bottom = Math.min(y + h, m.y + m.height);
        for (let wy = Math.max(y, m.y); wy < bottom; wy++) {
          let src = (wy - m.y) * m.width + (left - m.x);
          let dst = (wy - y) * w + (left - x);
          // Preserve byte views and non-grid coordinates for custom callers.
          if (!rgba || !Number.isInteger(src) || !Number.isInteger(dst)) {
            for (let wx = left; wx < right; wx++, src++, dst++) {
              if ((bits[src >> 3] | (extra?.[src >> 3] ?? 0)) & (1 << (src & 7)))
                pixels.fill(0, dst * 4, dst * 4 + 4);
            }
            continue;
          }
          // Mask rows are tightly packed. Trim the leading and trailing
          // bits of each row before enumerating only its covered pixels.
          const end = src + Math.ceil(right - left);
          while (src < end) {
            const byte = src >> 3, offset = src & 7;
            const count = Math.min(8 - offset, end - src);
            let owned = ((bits[byte] | (extra?.[byte] ?? 0)) >>> offset) & ((1 << count) - 1);
            while (owned) {
              rgba[dst + 31 - Math.clz32(owned & -owned)] = 0;
              owned &= owned - 1;
            }
            src += count;
            dst += count;
          }
        }
      }
    },
  };
}
