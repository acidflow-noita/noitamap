import type { BakedDziPlacement } from './baked-dzi-loader';
import type { TileSource } from 'openseadragon';
import { readMapAsset } from '../asset-transfer';
import catalog from './legacy-creatures/index.json';
import { archivedSpellTiles } from './legacy-spell-tiles';

// These Daily tiles already contain both the room and the old sprite.
// Clearing a silhouette would punch a hole through solid terrain. Replay
// the clean CPU pixels only on the exact pre-fix publications. The tile
// index is stable when a Daily moves to the previous slot.
const urls = import.meta.glob<string>('./legacy-creatures/*.bin', { eager: true, query: '?url', import: 'default' });
type Source = Pick<TileSource, 'maxLevel' | 'tileOverlap' | 'getTileWidth' | 'getTileHeight'> & {
  dimensions: { x: number; y: number };
};

export function creatureArchive(at: BakedDziPlacement) {
  const index = at.tileIndex;
  if (!index || !at.publication || at.pvt !== undefined || at.y !== -31744 || index.tileSize !== 512
    || index.width !== at.width || index.height !== 73728) return;
  const entry = catalog[index.sha256 as keyof typeof catalog];
  if (!entry || entry.x !== at.x || entry.width !== at.width || !at.publication.includes('"' + entry.renderId + '"')) return;
  const url = urls['./legacy-creatures/' + entry.file];
  // Terrain and item repairs include the surrounding scene and overlaid
  // sprites in both passes. Only change pixels matching the original.
  const powders = 'powders' in entry;
  if (url) return { url, powders, exact: powders || 'wand' in entry, id: entry.file.slice(0, -4) };
}

// getImageData returns unpremultiplied RGB. A translucent edge can lose
// one unit per channel during conversion through canvas's premultiplied
// backing store. Never relax the alpha check or change opaque terrain.
function sameCanvasEdge(pixel: number, source: number) {
  const alpha = source >>> 24;
  if (!alpha || alpha === 255 || (pixel >>> 24) !== alpha) return false;
  for (let shift = 0; shift < 24; shift += 8) {
    const a = Math.round(((pixel >>> shift) & 255) * alpha / 255);
    const b = Math.round(((source >>> shift) & 255) * alpha / 255);
    if (Math.abs(a - b) > 1) return false;
  }
  return true;
}

// The old canvas baker sometimes covered only part of an edge pixel.
// Accept a blend of the recorded inks, never a third marker's colour.
function blendedEdge(pixel: number, ink: number, ground: number) {
  if (pixel >>> 24 !== 255 || ground >>> 24 !== 255 || ink >>> 24 !== 255) return false;
  let low = 0, high = 1;
  for (let shift = 0; shift < 24; shift += 8) {
    const base = (ground >>> shift) & 255;
    const range = ((ink >>> shift) & 255) - base;
    const value = ((pixel >>> shift) & 255) - base;
    if (!range) {
      if (Math.abs(value) > 1) return false;
    } else {
      const fraction = value / range, rounding = 1 / Math.abs(range);
      low = Math.max(low, fraction - rounding);
      high = Math.min(high, fraction + rounding);
      if (low > high) return false;
    }
  }
  return true;
}

// Little-endian words. Each tile contains row runs of pairs of original
// and restored RGBA values. Lower levels were reduced separately with
// the same box filter as the baker, including neighbouring terrain.
export function decodeCreatureTiles(bytes: ArrayBuffer, exact = false) {
  const data = new Uint32Array(bytes);
  const tiles = new Map<number, Uint32Array>();
  let i = 1;
  for (let t = 0; t < data[0]; t++) {
    const id = data[i++], size = data[i++], end = i + size;
    if (!size || end > data.length) throw Error('Truncated creature tile');
    const runs = data.subarray(i, end);
    while (i < end) {
      const pos = data[i++], count = data[i++];
      if (!count || (pos & 65535) + count > 516 || pos >>> 16 >= 516) throw Error('Invalid creature run');
      i += count * 2;
    }
    if (i !== end) throw Error('Truncated creature run');
    tiles.set(id, runs);
  }
  if (i !== data.length) throw Error('Invalid creature patch size');
  const key = (level: number, column: number, row: number) => level << 16 | column << 8 | row;
  return {
    affected: (level: number, x: number, y: number) => tiles.has(key(level, x, y)),
    apply(level: number, x: number, y: number, ctx: CanvasRenderingContext2D) {
      const runs = tiles.get(key(level, x, y));
      if (!runs) return;
      let left = 516, right = 0, top = 516, bottom = 0;
      for (let p = 0; p < runs.length;) {
        const pos = runs[p++], count = runs[p++], u = pos & 65535, v = pos >>> 16;
        left = Math.min(left, u); right = Math.max(right, u + count);
        top = Math.min(top, v); bottom = Math.max(bottom, v + 1);
        p += 2 * count;
      }
      const image = ctx.getImageData(left, top, right - left, bottom - top);
      const rgba = new Uint32Array(image.data.buffer, image.data.byteOffset, image.data.byteLength / 4);
      let changed = false;
      for (let p = 0; p < runs.length;) {
        const pos = runs[p++], count = runs[p++];
        let offset = ((pos >>> 16) - top) * image.width + (pos & 65535) - left;
        for (let j = 0; j < count; j++, offset++) {
          const original = runs[p++], replacement = runs[p++];
          // A marker drawn over the old body must survive the repair.
          const pixel = rgba[offset];
          if (pixel === replacement) continue;
          if (pixel !== original && !(exact ? sameCanvasEdge(pixel, original)
            : blendedEdge(pixel, original, replacement))) continue;
          rgba[offset] = replacement;
          changed = true;
        }
      }
      if (changed) ctx.putImageData(image, left, top);
    },
  };
}

const pending = new Map<string, Promise<ReturnType<typeof decodeCreatureTiles>>>();
export function loadCreatureTiles(source: Source, at: BakedDziPlacement) {
  const archive = creatureArchive(at);
  if (!archive || source.maxLevel !== 17 || source.tileOverlap !== 2 || source.dimensions.x !== at.width
    || source.dimensions.y !== 73728 || source.getTileWidth(17) !== 512 || source.getTileHeight(17) !== 512) return;
  const { url, exact, powders, id } = archive;
  let task = pending.get(url);
  if (!task) {
    task = readMapAsset(signal => fetch(url, { signal, cache: 'force-cache' }), async response => {
      if (!response.ok || !response.body) throw Error('Missing creature tile data');
      const raw = response.body.pipeThrough(new DecompressionStream('gzip'));
      const base = decodeCreatureTiles(await new Response(raw).arrayBuffer(), exact);
      if (!exact || powders) return base;
      const spells = archivedSpellTiles(id, sameCanvasEdge);
      return {
        affected: (level, x, y) => base.affected(level, x, y) || spells.affected(level, x, y),
        apply(level, x, y, ctx) {
          base.apply(level, x, y, ctx);
          if (spells.affected(level, x, y)) return spells.apply(level, x, y, ctx)
            .catch(error => console.warn('[Daily] Spell restoration unavailable', error));
        },
      } satisfies ReturnType<typeof decodeCreatureTiles>;
    });
    pending.set(url, task);
    task.catch(() => pending.delete(url));
  }
  return task;
}
