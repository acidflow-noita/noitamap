import Flatbush from 'flatbush';
import type { TileSource } from 'openseadragon';
import type { MarkerItem } from './marker-projection';

type Source = Pick<TileSource, 'getLevelScale' | 'getTileWidth' | 'getTileHeight' | 'tileOverlap'> & {
  dimensions: { x: number; y: number };
};
type Placement = { pw: number; x: number; y: number; width: number };
type Body = { x: number; y: number; w: number; h: number; runs: Uint8Array };

// Bind the old footprint only to a marker selected for foreground repair.
// Restoring or indexing the same seed with newer tiles must not cut them.
export const priorCreatureBodies = new WeakMap<MarkerItem, string>();

export function creatureBodies(markers: MarkerItem[], pw: number) {
  const bodies: Body[] = [];
  const decoded = new Map<string, { w: number; h: number; runs: Uint8Array }>();
  for (const marker of markers) {
    if (marker.pw !== pw) continue;
    const encoded = priorCreatureBodies.get(marker);
    if (!encoded) continue;
    let body = decoded.get(encoded);
    if (!body) {
      const runs = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
      let w = 0, h = 0;
      for (let i = 2; i < runs.length; i += 3) {
        w = Math.max(w, runs[i] + runs[i + 2]);
        h = Math.max(h, runs[i + 1] + 1);
      }
      decoded.set(encoded, body = { w, h, runs });
    }
    bodies.push({ ...body, x: Math.round(marker.osdX) - body.runs[0], y: Math.round(marker.osdY) - body.runs[1] });
  }
  return bodies;
}

// Keep one spatial index per placement. Both tiles that carry an overlap
// need the same cut, including when the original sprite crossed a tile edge.
export function createCreatureTileRepair(source: Source, at: Placement, bodies: Body[]) {
  const index = new Flatbush(bodies.length);
  for (const b of bodies) index.add(b.x, b.y, b.x + b.w, b.y + b.h);
  index.finish();
  const pad = source.tileOverlap;
  function find(level: number, column: number, row: number) {
    const scale = source.getLevelScale(level) * source.dimensions.x / at.width;
    const w = source.getTileWidth(level), h = source.getTileHeight(level);
    const x = Math.max(0, column * w - pad), y = Math.max(0, row * h - pad);
    const ids = index.search(at.x + x / scale, at.y + y / scale,
      at.x + ((column + 1) * w + pad) / scale, at.y + ((row + 1) * h + pad) / scale);
    return { x, y, scale, ids };
  }
  return {
    affected(level: number, column: number, row: number) {
      return find(level, column, row).ids.length > 0;
    },
    apply(level: number, column: number, row: number, ctx: CanvasRenderingContext2D) {
      const { x, y, scale, ids } = find(level, column, row);
      if (!ids.length) return;
      // One union mask removes each painted texel once. At reduced levels
      // preserve fractional coverage instead of clearing whole bounding boxes.
      ctx.save();
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = '#000';
      ctx.beginPath();
      for (const id of ids) {
        const body = bodies[id], { runs } = body;
        for (let i = 2; i < runs.length; i += 3)
          ctx.rect((body.x + runs[i] - at.x) * scale - x, (body.y + runs[i + 1] - at.y) * scale - y,
            runs[i + 2] * scale, scale);
      }
      ctx.fill();
      ctx.restore();
    },
  };
}
