// The three ordinary gameplay views used to register the frozen scenery.
export const surfaceViews = [
  { x: -12400, y: -324 }, // snowy ridge
  { x: -4905, y: -141 },  // valley above the High Alchemist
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

// These foothill strips meet at matching heights in the original sheets.
// The etched foreground and the ridge beneath it must use identical columns.
type Valley = { center: number; start: number; end: number };
const near = [{ center: 375, start: 305, end: 426 }, { center: 28, start: -73, end: 97 }];
const far = [{ center: 278, start: 243, end: 336 }, { center: 132, start: 90, end: 155 }];

// Find a forward strip whose endpoints meet at the same height. If several
// match, prefer lower ground so filler never introduces another summit.
function foothill(top: Uint16Array, lo: number, hi: number, min: number, max: number, through?: number): Valley {
  let best = Infinity, start = lo, end = lo + min;
  for (let a = lo; a + min <= hi; a++) {
    if (through !== undefined && a > through) break;
    for (let b = a + min; b <= Math.min(hi, a + max); b++) {
      if (through !== undefined && b <= through) continue;
      const y = top[wrap(a, top.length)], last = top[wrap(b - 1, top.length)];
      const cost = Math.abs(y - last) * 4096 - Math.min(y, last) - (b - a) / top.length;
      if (cost < best) { best = cost; start = a; end = b; }
    }
  }
  return { start, end, center: through ?? Math.floor((start + end) / 2) };
}

function mountainGap(view: Sightline, rate: number, top: Uint16Array, valleys: Valley[]) {
  const width = top.length;
  const first = Math.ceil(view.gapStart - 0.5), end = Math.ceil(view.gapEnd - 0.5);
  const from = Math.floor(first + 0.5 + (view.left.x - leftOffset) * (rate - 1));
  const to = Math.floor(end + 0.5 + (view.right.x - leftOffset) * (rate - 1));
  const columns = new Uint16Array(end - first);
  const cuts: { at: number; valley: Valley }[] = [];
  for (let cycle = Math.floor(from / width) - 1; cycle <= Math.ceil(to / width) + 1; cycle++) {
    for (const valley of valleys) {
      const at = cycle * width + valley.center;
      if (at >= from && at < to) cuts.push({ at, valley });
    }
  }
  if (!cuts.length) {
    const valley = foothill(top, from, to, Math.min(16, to - from), Math.min(128, to - from));
    cuts.push({ at: valley.center, valley });
  }
  cuts.sort((a, b) => a.at - b.at);
  const padding = columns.length - (to - from);
  let dest = 0, source = from, inserted = 0;
  for (let i = 0; i < cuts.length; i++) {
    const { at, valley } = cuts[i];
    while (source < at) columns[dest++] = wrap(source++, width);
    const boundary = i + 1 === cuts.length ? to : (at + cuts[i + 1].at) / 2;
    const total = Math.round(padding * (boundary - from) / (to - from));
    const length = total - inserted;
    const period = valley.end - valley.start;
    const start = at - wrap(at - valley.start, width);
    const phase = at - start;
    const remainder = length % period;
    for (let k = 0; k < length - remainder; k++)
      columns[dest++] = wrap(start + (phase + k) % period, width);
    function finishStrip(length: number) {
      if (!length) return;
      const short = foothill(top, start, start + period, length, length, at);
      if (length > 1 && Math.abs(top[wrap(short.start, width)] - top[wrap(short.end - 1, width)]) > 2) {
        const half = Math.floor(length / 2);
        finishStrip(half);
        finishStrip(length - half);
        return;
      }
      for (let k = 0; k < length; k++)
        columns[dest++] = wrap(short.start + (at - short.start + k) % length, width);
    }
    finishStrip(remainder);
    inserted = total;
  }
  while (source < to) columns[dest++] = wrap(source++, width);
  return (wx: number) => columns[Math.min(columns.length - 1, Math.floor(wx) - first)];
}

type AlphaSheet = { width: number; height: number; alpha: Uint8Array };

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

export function sceneryColumns(id: number, sprite: AlphaSheet, rate: number) {
  const { width } = sprite;
  const valleys = (id === 5 || id === 6) && width === 1024 ? near : id === 7 && width === 800 ? far : undefined;
  let silhouette: Uint16Array | undefined;
  const cache = new Map<number, (wx: number) => number>();
  return (view: Sightline) => {
    let sample = cache.get(view.left.x);
    if (sample) return sample;
    const left = (view.left.x - leftOffset) * (rate - 1);
    const right = (view.right.x - leftOffset) * (rate - 1);
    if (valleys) {
      if (!silhouette) {
        silhouette = new Uint16Array(width).fill(sprite.height);
        for (let x = 0; x < width; x++) {
          for (let y = 0; y < sprite.height; y++) {
            if (sprite.alpha[y * width + x] > 127) { silhouette[x] = y; break; }
          }
        }
      }
      const gap = mountainGap(view, rate, silhouette, valleys);
      sample = wx => wx < view.gapStart ? wrap(Math.floor(wx + left), width) : gap(wx);
    } else {
      const join = cloudJoin(sprite, view, left, right);
      sample = wx => wrap(Math.floor(wx + (wx < join ? left : right)), width);
    }
    cache.set(view.left.x, sample);
    return sample;
  };
}
