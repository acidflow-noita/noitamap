// Surface sightlines at the snowy ridge, Alchemist, spawn, Mountain Lake and desert.
export const surfaceViews = [
  { x: -12400, y: -324 }, // snowy ridge
  { x: -4905, y: -141 },  // valley above the High Alchemist
  { x: 227, y: -85 },    // starting clearing
  { x: 2816, y: -64 },   // centre of the Mountain Lake scene at (2560, 0)
  { x: 15100, y: -65 },   // eastern desert
] as const;

const viewWidth = 427;
const leftOffset = 214.5;
const wrap = (x: number, width: number) => x - Math.floor(x / width) * width;

type View = { x: number; y: number };
export interface Sightline { left: View; right: View; gapStart: number; gapEnd: number }

function interval(x: number, views: readonly View[], worldWidth: number): Sightline {
  const world = Math.floor((x - (views[0].x - leftOffset)) / worldWidth);
  const localX = x - world * worldWidth;
  let i = views.length - 1;
  while (localX < views[i].x - leftOffset) i--;
  const left = { x: views[i].x + world * worldWidth, y: views[i].y };
  const next = views[(i + 1) % views.length];
  const right = { x: next.x + (world + Number(i === views.length - 1)) * worldWidth, y: next.y };
  return { left, right, gapStart: left.x - leftOffset + viewWidth, gapEnd: right.x - leftOffset };
}

export function surfaceColumns(x: number, step: number, width: number, views: readonly View[] = surfaceViews, worldWidth = 70 * 512) {
  const heights = new Int16Array(width);
  const spans: { first: number; end: number; view: Sightline }[] = [];
  let first = 0;
  while (first < width) {
    const view = interval(x + (first + 0.5) * step, views, worldWidth);
    const end = Math.min(width, Math.max(first + 1, Math.ceil((view.gapEnd - x) / step - 0.5)));
    for (let i = first; i < end; i++) {
      const wx = x + (i + 0.5) * step;
      const t = Math.max(0, (wx - view.gapStart) / (view.gapEnd - view.gapStart));
      heights[i] = Math.round(view.left.y + (view.right.y - view.left.y) * t * t * (3 - 2 * t));
    }
    spans.push({ first, end, view });
    first = end;
  }
  return { heights, spans };
}

type AlphaSheet = { width: number; height: number; alpha: Uint8Array };

// Read the ridge once. Its upper silhouettes, including the etched church,
// stay at native scale. The slopes share the extra width between viewpoints.
function mountainShape(sprite: AlphaSheet) {
  const { width, height, alpha } = sprite;
  const tops = new Uint16Array(width).fill(height);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      if (alpha[y * width + x] > 127) { tops[x] = y; break; }
    }
  }
  const high = Math.min(...tops), low = Math.max(...tops);
  const shoulder = high + (low - high) * 0.45;
  const slopes = Float64Array.from(tops, y => Math.max(0, y - shoulder));
  const peaks = new Set<number>();
  // Match visible summits, ignoring isolated pixel steps on long slopes.
  const radius = Math.min(24, Math.floor((width - 1) / 2));
  for (let x = 0; x < width; x++) {
    const tip = tops[x];
    let before = tip, after = tip, summit = true;
    for (let dx = 1; dx <= radius; dx++) {
      const a = tops[wrap(x - dx, width)], b = tops[wrap(x + dx, width)];
      if (a <= tip || b < tip) { summit = false; break; }
      before = Math.max(before, a);
      after = Math.max(after, b);
    }
    if (summit && Math.min(before, after) - tip >= 5) peaks.add(x);
  }
  return { slopes, peaks };
}

function projectGap(view: Sightline, left: number, right: number, rate: number,
  { slopes, peaks }: ReturnType<typeof mountainShape>) {
  const first = Math.floor(view.gapStart + left), end = Math.floor(view.gapEnd + right);
  const length = view.gapEnd - view.gapStart, width = slopes.length;
  const columns = new Uint16Array(length);
  if (end <= first) {
    // Two nearby frozen views can contain the same part of a sheet. Join
    // across their overlap without inserting another full mountain range.
    for (let i = 0; i < length; i++) columns[i] = wrap(Math.floor(first + (end - first) * i / length), width);
    return columns;
  }

  let start = first, startX = 0;
  function join(stop: number, stopX: number) {
    const extra = stopX - startX - (stop - start);
    let total = 0;
    for (let u = start; u < stop; u++) total += slopes[wrap(u, width)];
    let accumulated = 0, x = startX;
    for (let u = start; u < stop; u++) {
      const texel = wrap(u, width);
      accumulated += total ? slopes[texel] / total : 1 / (stop - start);
      const next = u + 1 === stop ? stopX : startX + u + 1 - start + Math.round(extra * accumulated);
      columns.fill(texel, x, next);
      x = next;
    }
    start = stop;
    startX = stopX;
  }
  for (let u = first + 1; u < end; u++) {
    if (!peaks.has(wrap(u, width))) continue;
    // Invert the game camera's center sample to place the summit in the
    // same part of the world. Leave room for both neighboring frozen views.
    const x = Math.round((u - leftOffset) / rate + leftOffset - view.gapStart);
    if (x - startX >= u - start && length - x >= end - u) join(u, x);
  }
  join(end, length);
  return columns;
}

// For tiled clouds, switch between the two registered sheets where adjacent
// columns have the closest coverage. Every column on either side stays 1:1.
function cloudJoin(sprite: AlphaSheet, view: Sightline, left: number, right: number) {
  const { width, height, alpha } = sprite;
  const middle = (view.gapStart + view.gapEnd) / 2;
  let best = middle, minimum = Infinity;
  for (let offset = 0; offset < width; offset++) {
    const x = Math.floor(middle) + (offset % 2 ? 1 : -1) * Math.ceil(offset / 2);
    const a = wrap(Math.floor(x - 0.5 + left), width), b = wrap(Math.floor(x + 0.5 + right), width);
    let cost = 0;
    for (let y = 0; y < height && cost < minimum; y += 4)
      cost += Math.abs(alpha[y * width + a] - alpha[y * width + b]);
    if (cost < minimum) { minimum = cost; best = x; }
    if (!minimum) break;
  }
  return best;
}

export function sceneryColumns(id: number, sprite: AlphaSheet, rate: number, phase = 0) {
  const { width } = sprite;
  const mountain = id >= 5 && id <= 7 ? mountainShape(sprite) : undefined;
  const cache = new Map<number, (wx: number) => number>();
  return (view: Sightline) => {
    let sample = cache.get(view.left.x);
    if (!sample) {
      const left = (view.left.x - leftOffset) * (rate - 1) + phase;
      const right = (view.right.x - leftOffset) * (rate - 1) + phase;
      if (mountain) {
        const columns = projectGap(view, left, right, rate, mountain);
        sample = wx => wx < view.gapStart ? wrap(Math.floor(wx + left), width) : columns[Math.floor(wx - view.gapStart)];
      } else {
        const join = cloudJoin(sprite, view, left, right);
        sample = wx => wrap(Math.floor(wx + (wx < join ? left : right)), width);
      }
      cache.set(view.left.x, sample);
    }
    return sample;
  };
}
