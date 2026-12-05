/** Private, exact starting-view eligibility. No decoding or image generation
 * at round time: the export already recorded the native nonblack pixels. */
import { featurelessDifficulty, featurelessKind, reviewsMaterialStarts, type AreaDefinition } from "./area-rules.ts";
import { cameraRect, intersection } from "./clue-camera.ts";
import type { PrivateImageSet } from "./image-game-server.ts";
import type { Bounds, Point } from "./rules.ts";

export const SOLID_START_LEVEL = 4;

export type ImageContent =
  | "empty"
  | "full"
  | { rectangles: string }
  | [number, number, number, number][];

function* contentRectangles(content: Exclude<ImageContent, string>) {
  if (Array.isArray(content)) yield* content;
  else {
    const bytes = Uint8Array.from(atob(content.rectangles), (char) =>
      char.charCodeAt(0),
    );
    if (bytes.length % 8)
      throw new Error("Invalid native image content index.");
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < bytes.length; i += 8)
      yield [
        view.getUint16(i, true),
        view.getUint16(i + 2, true),
        view.getUint16(i + 4, true),
        view.getUint16(i + 6, true),
      ];
  }
}

/** Disjoint horizontal strips of a rectangle union, so overlapping views do
 * not make starts near tile seams or many terrain pixels more likely. */
function union(rectangles: Bounds[]): Bounds[] {
  const events = rectangles
    .flatMap((r, id) => [
      { y: r.y, id, start: true },
      { y: r.y + r.height, id, start: false },
    ])
    .sort((a, b) => a.y - b.y);
  const active = new Map<number, Bounds>();
  const result: Bounds[] = [];
  let i = 0;
  while (i < events.length) {
    const y = events[i].y;
    while (i < events.length && events[i].y === y) {
      const event = events[i++];
      if (event.start) active.set(event.id, rectangles[event.id]);
      else active.delete(event.id);
    }
    if (i === events.length || !active.size) continue;
    const height = events[i].y - y;
    let left: number | undefined,
      right = -Infinity;
    for (const r of [...active.values()].sort((a, b) => a.x - b.x)) {
      if (left !== undefined && r.x > right) {
        result.push({ x: left, y, width: right - left, height });
        left = r.x;
      } else if (left === undefined) left = r.x;
      right = Math.max(right, r.x + r.width);
    }
    if (left !== undefined)
      result.push({ x: left, y, width: right - left, height });
  }
  return result;
}

export interface StartSampler {
  readonly pixels: number;
  /** Private build input for the compact Worker sampler; never public clue data. */
  readonly rectangles: readonly Bounds[];
  contains(point: Point): boolean;
  sample(random: () => number): Point;
}

/** Keep the answer in its semantic area, but allow the visible terrain pixel
 * anywhere in the initial view, including across a biome or image boundary. */
export function prepareAreaStarts(
  index: PrivateImageSet,
  area: AreaDefinition,
): StartSampler {
  if (!area.runs?.length || !Number.isInteger(area.originY))
    throw new Error(`Area ${area.id}: missing starting-location mask.`);
  const c = index.capture;
  const solid = index.solidViews;
  if (solid && (solid.imageVersion !== index.version || solid.level !== SOLID_START_LEVEL))
    throw new Error('Solid-view mask does not match the prepared images.');
  if (solid && (!Array.isArray(solid.rectangles) || solid.rectangles.some(r =>
    ![r.x, r.y, r.width, r.height].every(Number.isSafeInteger) || r.width <= 0 || r.height <= 0)))
    throw new Error('Invalid solid-view mask.');
  const excluded = solid?.rectangles ?? [];
  const initial = cameraRect({ dx: 0, dy: 0, level: 0 });
  const widest = cameraRect({ dx: 0, dy: 0, level: 6 });
  const allowed = {
    x: c.originX - widest.x,
    y: c.originY - widest.y,
    width: c.width - widest.width + 1,
    height: c.height - widest.height + 1,
  };
  const strips: Bounds[] = [];
  if (allowed.width > 0 && allowed.height > 0)
    for (const [row, start, end] of area.runs) {
      const mask = intersection(
        {
          x: -17920 + start * 512,
          y: area.originY! + row * 512,
          width: (end - start) * 512,
          height: 512,
        },
        allowed,
      );
      if (!mask) continue;
      const rectangles: Bounds[] = [];
      // Only inspect tiles that can contribute a pixel to these starting views.
      const firstX = Math.floor((mask.x + initial.x - c.originX) / c.tileSize);
      const firstY = Math.floor((mask.y + initial.y - c.originY) / c.tileSize);
      const lastX = Math.floor(
        (mask.x + mask.width - 1 + initial.x + initial.width - 1 - c.originX) /
          c.tileSize,
      );
      const lastY = Math.floor(
        (mask.y +
          mask.height -
          1 +
          initial.y +
          initial.height -
          1 -
          c.originY) /
          c.tileSize,
      );
      for (let y = firstY; y <= lastY; y++)
        for (let x = firstX; x <= lastX; x++) {
          const id = index.levels[c.maxLevel].images[`${x},${y}`];
          const image = index.images[id];
          if (!image?.content)
            throw new Error(
              "Native image content index is missing. Run the whole-map image export.",
            );
          if (image.content === "empty") continue;
          const core = {
            x: c.originX + x * c.tileSize,
            y: c.originY + y * c.tileSize,
            width: Math.min(c.tileSize, c.width - x * c.tileSize),
            height: Math.min(c.tileSize, c.height - y * c.tileSize),
          };
          const offsetX = core.x - (x ? c.overlap : 0);
          const offsetY = core.y - (y ? c.overlap : 0);
          const content: Bounds[] =
            image.content === "full"
              ? [core]
              : Array.from(
                  contentRectangles(image.content),
                  ([rx, ry, width, height]) => ({
                    x: offsetX + rx,
                    y: offsetY + ry,
                    width,
                    height,
                  }),
                );
          for (const rectangle of content) {
            const pixels = intersection(rectangle, core);
            if (!pixels) continue;
            // All integer centres whose initial window contains at least one of
            // these pixels. The +1 is essential for the half-open pixel edges.
            const eligible = intersection(mask, {
              x: pixels.x - initial.x - initial.width + 1,
              y: pixels.y - initial.y - initial.height + 1,
              width: pixels.width + initial.width - 1,
              height: pixels.height + initial.height - 1,
            });
            if (eligible) rectangles.push(eligible);
          }
        }
      const candidates = union(rectangles);
      const cuts = excluded.filter(r => r.x < mask.x + mask.width && r.x + r.width > mask.x
        && r.y < mask.y + mask.height && r.y + r.height > mask.y);
      if (candidates.length && cuts?.length) {
        const { inside, outside } = partitionStarts(candidates, cuts);
        strips.push(...(inside.length ? outside : candidates));
      } else strips.push(...candidates);
    }
  return startSampler(strips);
}

export function startSampler(strips: readonly Bounds[]): StartSampler {
  const cumulative: number[] = [];
  let pixels = 0;
  for (const r of strips) {
    pixels += r.width * r.height;
    cumulative.push(pixels);
  }
  return {
    pixels,
    rectangles: strips,
    contains: (p) =>
      strips.some(
        (r) =>
          p.x >= r.x &&
          p.x < r.x + r.width &&
          p.y >= r.y &&
          p.y < r.y + r.height,
      ),
    sample(random) {
      if (!pixels)
        throw new Error('Area has no starting views containing terrain.');
      const value = random();
      if (!Number.isFinite(value) || value < 0 || value >= 1)
        throw new Error("Random source must return a finite number in [0, 1)");
      let low = 0,
        high = strips.length - 1;
      const position = Math.min(pixels - 1, Math.floor(value * pixels));
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (cumulative[middle] <= position) low = middle + 1;
        else high = middle;
      }
      const r = strips[low],
        offset = position - (cumulative[low - 1] ?? 0);
      return {
        x: r.x + (offset % r.width),
        y: r.y + Math.floor(offset / r.width),
      };
    },
  };
}

/** Sweep disjoint source rectangles through a mask without enumerating native
 * pixels. Both halves retain uniform integer-position sampling. */
export function partitionStarts(source: readonly Bounds[], mask: readonly Bounds[]) {
  const events = [...source.map((rect, id) => ({ rect, id, group: 0 })),
    ...mask.map((rect, id) => ({ rect, id, group: 1 }))].flatMap(entry => [
      { ...entry, y: entry.rect.y, start: true }, { ...entry, y: entry.rect.y + entry.rect.height, start: false },
    ]).sort((a, b) => a.y - b.y);
  const active = [new Map<number, Bounds>(), new Map<number, Bounds>()];
  const inside: Bounds[] = [], outside: Bounds[] = [];
  const intervals = (rects: Iterable<Bounds>) => {
    const result: [number, number][] = [];
    for (const r of [...rects].sort((a, b) => a.x - b.x)) {
      const last = result.at(-1);
      if (last && r.x <= last[1]) last[1] = Math.max(last[1], r.x + r.width);
      else result.push([r.x, r.x + r.width]);
    }
    return result;
  };
  let i = 0;
  while (i < events.length) {
    const y = events[i].y;
    while (i < events.length && events[i].y === y) {
      const event = events[i++];
      if (event.start) active[event.group].set(event.id, event.rect);
      else active[event.group].delete(event.id);
    }
    if (i === events.length || !active[0].size) continue;
    const height = events[i].y - y, cuts = intervals(active[1].values());
    for (const [left, right] of intervals(active[0].values())) {
      let x = left;
      for (const [from, to] of cuts) {
        if (to <= x) continue;
        if (from >= right) break;
        if (from > x) outside.push({ x, y, width: from - x, height });
        const begin = Math.max(x, from), end = Math.min(right, to);
        inside.push({ x: begin, y, width: end - begin, height }); x = end;
        if (x === right) break;
      }
      if (x < right) outside.push({ x, y, width: right - x, height });
    }
  }
  return { inside, outside };
}

export function areaStartVariants(index: PrivateImageSet, area: AreaDefinition, starts = prepareAreaStarts(index, area)) {
  const evidence = index.viewDifficulty;
  if (!evidence || !reviewsMaterialStarts(area)) return featurelessKind(area) ? [] : [{ definition: area, sampler: starts }];
  if (evidence.schemaVersion !== 1 || evidence.imageVersion !== index.version || evidence.cellSize !== 32)
    throw new Error('View difficulty does not match the prepared images.');
  const playable = (rectangles: readonly Bounds[]) => {
    const cuts = evidence.materialOnly;
    if (!cuts?.length) return startSampler(rectangles);
    // Adjacent sweep strips with identical spans represent a single sampler rectangle.
    // Keep their upload and per-game download small even across large rock regions.
    const merged: Bounds[] = [], lastBySpan = new Map<string, Bounds>();
    for (const strip of partitionStarts(rectangles, cuts).outside) {
      const key = strip.x + ',' + strip.width;
      const last = lastBySpan.get(key);
      if (last && last.y + last.height === strip.y) last.height += strip.height;
      else { merged.push(strip); lastBySpan.set(key, strip); }
    }
    return startSampler(merged);
  };
  if (!featurelessKind(area)) return [{ definition: area, sampler: playable(starts.rectangles) }];
  const mask = evidence.areas[area.id];
  if (!mask) return [];
  const openings = evidence.openingLandmarks?.[area.id] ?? [];
  if ([mask, openings].some(rectangles => rectangles.some(r =>
    ![r.x, r.y, r.width, r.height].every(Number.isSafeInteger) || r.width <= 0 || r.height <= 0)))
    throw new Error('Invalid view-difficulty mask.');
  const { inside, outside } = partitionStarts(starts.rectangles, mask);
  return [
    { definition: area, sampler: playable(partitionStarts(outside, openings).inside) },
    { definition: featurelessDifficulty(area), sampler: startSampler(inside) },
  ].filter(variant => variant.sampler.pixels > 0);
}
