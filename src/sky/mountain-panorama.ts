// DESIGN_PLAYER_START_POS_X/Y in data/magic_numbers.xml.
export const startingClearing = { x: 227, y: -85 } as const;

// Fixed gameplay cameras used to register the surface panorama.
export const surfaceViews = [
  { x: -12400, y: -324 }, // snowy ridge
  { x: -4905, y: -141 },  // valley above the High Alchemist
  startingClearing,
  { x: 2816, y: -64 },   // centre of the Mountain Lake scene at (2560, 0)
  { x: 6189, y: -26 },   // desert ruins hillside, measured with GameGetCameraPos
  { x: 15100, y: -65 },   // eastern desert
] as const;

const viewWidth = 427;
const leftOffset = 214.5;
const wrap = (x: number, width: number) => x - Math.floor(x / width) * width;

type View = { x: number; y: number };
export interface Sightline { left: View; right: View; gapStart: number; gapEnd: number }

// Three complete worlds plus the two end intervals fit in 24 entries.
// The last interval has a different right edge on shorter world layouts.
const sightlineKey = (view: Sightline) =>
  `${view.left.x}/${view.right.x}/${view.gapStart}/${view.gapEnd}`;
function remember<T>(cache: Map<string, T>, key: string, value: T) {
  if (cache.size >= 24) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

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

// Locate the crests and the saddles separating them in the original sheet.
function silhouette(sprite: AlphaSheet, threshold: number) {
  const { width, height, alpha } = sprite;
  const tops = new Uint16Array(width).fill(height);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      if (alpha[y * width + x] > threshold) { tops[x] = y; break; }
    }
  }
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
  // Disconnected silhouettes have entire columns of clear sky between objects.
  const empty = tops.some(t => t === height) ? Uint8Array.from(tops, (t, x) => {
    if (t !== height) return 0;
    for (let y = 0; y < height; y++) if (alpha[y * width + x]) return 0;
    return 1;
  }) : undefined;
  return { tops, peaks, empty };
}

// Between observations, join neighboring mountain ridges at their saddles.
// Isolated silhouettes and clouds can turn back along the same lower contour.
function walkLowerSilhouette(tops: Uint16Array, peaks?: ReadonlySet<number>) {
  const width = tops.length;
  let summit = 0;
  for (let i = 1; i < width; i++) if (tops[i] < tops[summit]) summit = i;
  const reach = Math.floor(width / 4);
  let hasAdjacentCrest = false;
  function shoulder(direction: number) {
    let best = summit;
    for (let d = 1; d <= reach; d++) {
      const u = summit + d * direction;
      const column = wrap(u, width);
      if (peaks?.has(column)) { hasAdjacentCrest = true; break; }
      if (tops[column] > tops[wrap(best, width)]) best = u;
    }
    return best;
  }
  let west = shoulder(-1), east = shoulder(1);
  if (hasAdjacentCrest) {
    // Meet at the same elevation without crossing another summit on either side.
    const level = Math.min(tops[wrap(west, width)], tops[wrap(east, width)]);
    while (tops[wrap(west, width)] > level) west++;
    while (tops[wrap(east, width)] > level) east--;
  }
  const skip = east - west, span = width - skip;
  function walk(from: number, direction: number) {
    const stop = direction > 0 ? west : east;
    const available = wrap((stop - from) * direction, width);
    const turn = from + available * direction;
    return (distance: number) => {
      if (distance <= available) return from + distance * direction;
      if (hasAdjacentCrest) return turn + direction * (skip + 1 + wrap(distance - available - 1, span));
      const excursion = wrap(distance - available, 2 * span);
      return turn - direction * Math.min(excursion, 2 * span - excursion);
    };
  }
  return walk;
}

// Preserve each registered view and each summit at its camera longitude. Where
// adjacent observations overlap, join complete source strips at their closest
// matching slopes. All samples come from the original row of the artwork.
function projectGap(view: Sightline, left: number, right: number, rate: number, phase: number,
  { tops, peaks, empty }: ReturnType<typeof silhouette>, cloud?: AlphaSheet) {
  const first = Math.floor(view.gapStart + left), end = Math.floor(view.gapEnd + right);
  const length = view.gapEnd - view.gapStart, width = tops.length;
  const columns = new Int32Array(length);
  const walk = walkLowerSilhouette(tops, cloud ? undefined : peaks);
  let start = first, startX = 0;
  function join(stop: number, stopX: number) {
    const distance = stopX - startX;
    if (!distance) return;
    if (empty) {
      let a = 0, b = 0;
      while (a < width && !empty[wrap(start + a, width)]) a++;
      while (b < width && !empty[wrap(stop - b, width)]) b++;
      if (a + b <= distance && a < width && b < width) {
        const clear = start + a;
        columns.fill(clear, startX, stopX);
        for (let i = 0; i < a; i++) columns[startX + i] = start + i;
        for (let i = 1; i <= b; i++) columns[stopX - i] = stop - i;
        start = stop;
        startX = stopX;
        return;
      }
    }
    const outgoing = walk(start, 1), incoming = walk(stop, -1);
    const middle = distance / 2;
    let cut = Math.floor(middle), minimum = Infinity;
    const margin = Math.min(Math.floor(distance / 3), Math.ceil(viewWidth / 2));
    const reach = Math.min(width / 2, middle - margin);
    for (let x = Math.ceil(middle - reach); x <= Math.floor(middle + reach); x++) {
      let cost = Math.abs(x - middle) / Math.max(1, distance);
      for (const dx of [-8, -2, 0, 2, 8]) {
        if (x + dx < 0 || x + dx > distance) continue;
        cost += Math.abs(tops[wrap(outgoing(x + dx), width)] - tops[wrap(incoming(distance - x - dx), width)]);
      }
      // Match the puffs inside a cloud as well as its outline. Their authored
      // alpha bands can differ even where adjacent outer contours are level.
      if (cloud && cost < minimum) {
        const a = wrap(outgoing(x), width), b = wrap(incoming(distance - x), width);
        for (let y = Math.min(tops[a], tops[b]); y < cloud.height && cost < minimum; y += 8)
          cost += Math.abs(cloud.alpha[y * width + a] - cloud.alpha[y * width + b]) / 32;
      }
      if (cost < minimum) { minimum = cost; cut = x; }
    }
    for (let x = 0; x < distance; x++)
      columns[startX + x] = x < cut ? outgoing(x) : incoming(distance - x);
    start = stop;
    startX = stopX;
  }
  for (let u = first + 1; u < end; u++) {
    if (!peaks.has(wrap(u, width))) continue;
    const x = Math.round((u - leftOffset - phase) / rate + leftOffset - view.gapStart);
    if (x - startX >= u - start && length - x >= end - u) join(u, x);
  }
  join(end, length);
  return columns;
}

// For the storm ceiling, switch between registered sheets where adjacent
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

// Keep the unwrapped source coordinate until we recover its camera. Wrapping
// the ridge first would lose which repeat of the cloud sheets was visible.
export function sceneryCamera(id: number, sprite: AlphaSheet, rate: number, phase = 0) {
  const ordinaryCloud = id === 3 || id === 4;
  const shape = ordinaryCloud || (id >= 5 && id <= 7)
    ? silhouette(sprite, ordinaryCloud ? 0 : 127) : undefined;
  const cache = new Map<string, (wx: number) => number>();
  return (view: Sightline) => {
    const key = sightlineKey(view);
    let sample = cache.get(key);
    if (!sample) {
      const left = (view.left.x - leftOffset) * (rate - 1) + phase;
      const right = (view.right.x - leftOffset) * (rate - 1) + phase;
      if (shape) {
        const columns = projectGap(view, left, right, rate, phase, shape, ordinaryCloud ? sprite : undefined);
        sample = wx => wx < view.gapStart ? view.left.x - leftOffset :
          (columns[Math.floor(wx - view.gapStart)] + 0.5 - wx - phase) / (rate - 1);
      } else {
        const join = cloudJoin(sprite, view, left, right);
        sample = wx => (wx < join ? view.left.x : view.right.x) - leftOffset;
      }
      remember(cache, key, sample);
    }
    return sample;
  };
}

export function sceneryColumns(id: number, sprite: AlphaSheet, rate: number, phase = 0,
  cameraForView = sceneryCamera(id, sprite, rate, phase)) {
  return (view: Sightline) => {
    const cameraLeft = cameraForView(view);
    return (wx: number) => wrap(Math.floor(wx + cameraLeft(wx) * (rate - 1) + phase), sprite.width);
  };
}

// A ridge can join two observations where its opaque slopes already agree.
// If the translucent bank has a different outline there, carry its outgoing
// or incoming artwork to the nearest matching column at the original scale.
export function ridgeCloudColumns(sprite: AlphaSheet, rate: number, phase: number,
  ridgeCamera: ReturnType<typeof sceneryCamera>) {
  return prepareRidgeCloud(sprite, rate, ridgeCamera)(phase);
}

/** A change of seed moves the bank but leaves the ridge and source alpha
 * intact. Keep the unrounded positions so fractional drift still determines
 * every source column and the exact order of ties at a cut. */
export function prepareRidgeCloud(sprite: AlphaSheet, rate: number,
  ridgeCamera: ReturnType<typeof sceneryCamera>) {
  const { width, height, alpha } = sprite;
  const bases = new Map<string, Float64Array>();
  const pixels = new Uint8Array(alpha.length), totalAlpha = new Uint32Array(width);
  const first = new Uint32Array(width).fill(height), end = new Uint32Array(width);
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      const value = alpha[y * width + x];
      if (!value) continue;
      pixels[x * height + y] = value;
      if (first[x] === height) first[x] = y;
      end[x] = y + 1;
      totalAlpha[x] += value;
    }
  }
  function distance(a: number, b: number, limit = Infinity) {
    // The difference of column sums is a lower bound on the sum of
    // absolute differences. Only strictly smaller candidates can win.
    if (Math.abs(totalAlpha[a] - totalAlpha[b]) >= limit) return limit;
    let total = 0;
    const stop = Math.max(end[a], end[b]);
    for (let y = Math.min(first[a], first[b]); y < stop && total < limit; y++)
      total += Math.abs(pixels[a * height + y] - pixels[b * height + y]);
    return total;
  }
  let nativeStep = 0;
  for (let u = 0; u < width; u++) nativeStep = Math.max(nativeStep, distance(u, (u + 1) % width));
  const signedStep = (a: number, b: number) => wrap(b - a + width / 2, width) - width / 2;
  function join(view: Sightline, phase: number) {
    const start = view.gapStart, n = view.gapEnd - start;
    // Include one column of each protected gameplay view at the two ends.
    const key = sightlineKey(view);
    let base = bases.get(key);
    if (!base) {
      const camera = ridgeCamera(view);
      base = new Float64Array(n + 2);
      base[0] = start - 1 + (view.left.x - leftOffset) * (rate - 1);
      for (let i = 1; i <= n; i++) {
        const wx = start + i - 1;
        base[i] = wx + camera(wx) * (rate - 1);
      }
      base[n + 1] = view.gapEnd + (view.right.x - leftOffset) * (rate - 1);
      remember(bases, key, base);
    }
    const source = new Int32Array(n + 2);
    const cuts = [];
    for (let i = 0; i < source.length; i++) {
      source[i] = wrap(Math.floor(base[i] + phase), width);
      if (i && Math.abs(signedStep(source[i - 1], source[i])) > 2) cuts.push(i);
    }
    if (!cuts.length) return source;
    const columns = source.slice();
    for (let j = 0; j < cuts.length; j++) {
      const cut = cuts[j];
      let best = cut, cost = distance(source[cut - 1], source[cut]);
      if (cost <= nativeStep) continue;
      const lo = j ? Math.ceil((cuts[j - 1] + cut) / 2) : 1;
      const hi = j + 1 < cuts.length ? Math.floor((cut + cuts[j + 1]) / 2) : n + 1;
      const outgoing = Math.sign(signedStep(source[Math.max(lo - 1, cut - 4)], source[cut - 1])) || 1;
      const incoming = Math.sign(signedStep(source[cut], source[Math.min(hi, cut + 3)])) || 1;
      const west = (i: number) => wrap(source[cut - 1] + (i - cut + 1) * outgoing, width);
      const east = (i: number) => wrap(source[cut] + (i - cut) * incoming, width);
      const reach = Math.min(width, Math.max(hi - cut, cut - lo));
      for (let d = 1; d <= reach && cost > nativeStep; d++) {
        for (const i of [cut - d, cut + d]) {
          if (i < lo || i > hi) continue;
          const delta = i < cut ? distance(source[i - 1], east(i), cost) : distance(west(i - 1), source[i], cost);
          if (delta < cost) { cost = delta; best = i; }
        }
      }
      for (let i = best; i < cut; i++) columns[i] = east(i);
      for (let i = cut; i < best; i++) columns[i] = west(i);
      if (cost > nativeStep) {
        // If the profiles never meet, traverse the intervening real texels.
        // Grow only as far as needed, staying outside the registered views.
        let a = best - 1, b = best;
        let delta = signedStep(columns[a], columns[b]);
        while (Math.abs(delta) > b - a && (a > lo - 1 || b < hi)) {
          if (a > lo - 1) a--;
          if (b < hi) b++;
          delta = signedStep(columns[a], columns[b]);
        }
        const spare = b - a - Math.abs(delta);
        if (spare >= 0) {
          const turn = Math.floor(spare / 2), direction = Math.sign(delta) || outgoing;
          for (let k = 1; k < b - a; k++) {
            const step = k <= turn ? -k : k - 2 * turn - spare % 2;
            columns[a + k] = wrap(columns[a] + direction * step, width);
          }
        }
      }
    }
    return columns;
  }
  return (phase: number) => {
    const cache = new Map<string, Int32Array>();
    return (view: Sightline) => {
      const key = sightlineKey(view);
      let columns = cache.get(key);
      if (!columns) {
        columns = join(view, phase);
        remember(cache, key, columns);
      }
      const shift = (view.left.x - leftOffset) * (rate - 1);
      return (wx: number) => wx < view.gapStart ? wrap(Math.floor(wx + shift + phase), width) :
        columns[1 + Math.floor(wx - view.gapStart)];
    };
  };
}
