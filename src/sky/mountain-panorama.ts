// X coordinates in Noita's mountain PNGs. The foreground silhouette and its
// etched detail are registered to the same columns. Keep the complete ridge
// visible from the Alchemist camera together, including neighbouring slopes.
type Strip = readonly [start: number, end: number];
type Valley = { center: number; strips: readonly [Strip, Strip] };
interface MountainSheet {
  width: number; depth: number; summit: number; otherSummit: number;
  west: Valley; east: Valley;
}
// Each pair of foothill strips meets at the same height and uses the same
// rock shading at its ends. The east foreground valley crosses texture X=0.
const near: MountainSheet = { width: 1024, depth: 25, summit: 647, otherSummit: 220,
  west: { center: 375, strips: [[305, 426], [282, 445]] },
  east: { center: 28, strips: [[951, 1121], [943, 1135]] } };
const far: MountainSheet = { width: 800, depth: 40, summit: 644, otherSummit: 195,
  west: { center: 278, strips: [[243, 336], [220, 353]] },
  east: { center: 132, strips: [[90, 155], [78, 160]] } };

const wrap = (value: number, period: number) => value - period * Math.floor(value / period);

// A fixed map has more ground between native sightlines than there are
// mountain texels. Keep both ridges at 1:1 and bridge the intervening ground
// with forward samples of the original foothills. Whole strips preserve
// the source pixel scale and avoid inventing peaks by reflecting a slope.
function fillValley(columns: Uint16Array, start: number, end: number, valley: Valley, width: number) {
  const length = end - start;
  const [a, b] = valley.strips;
  const lengthA = a[1] - a[0], lengthB = b[1] - b[0];
  let countA = Math.floor(length / lengthA);
  while (countA >= 0 && (length - countA * lengthA) % lengthB) countA--;
  if (countA < 0) throw new Error('Foothill strips do not fit the native mountain period');
  const count = countA + (length - countA * lengthA) / lengthB;
  let dest = start;
  for (let i = 0; i < count; i++) {
    const [left, right] = Math.floor((i + 1) * countA / count) > Math.floor(i * countA / count) ? a : b;
    const phase = wrap(valley.center - left, width);
    for (let j = 0; j < right - left; j++) columns[dest++] = wrap(left + wrap(phase + j, right - left), width);
  }
}

function ridgeColumns(sheet: MountainSheet, frameLeft: number, scale: number) {
  const { width, depth, summit, west, east, otherSummit } = sheet;
  const rate = scale / depth;
  // At the stock resolution these are exactly 8,540 and 10,675 world pixels.
  const period = Math.round(width / rate);
  const summitInFrame = wrap(summit - frameLeft * rate, width);
  const origin = frameLeft + summitInFrame - wrap(summit - west.center, width);
  const ridgeEnd = wrap(east.center - west.center, width);
  const otherCenter = wrap(summit - west.center, width) + wrap(otherSummit - summit, width) / rate;
  const otherStart = Math.round(otherCenter - wrap(otherSummit - east.center, width));
  const otherEnd = otherStart + width - ridgeEnd;
  const columns = new Uint16Array(period);
  for (let i = 0; i < ridgeEnd; i++) columns[i] = wrap(west.center + i, width);
  fillValley(columns, ridgeEnd, otherStart, east, width);
  for (let i = otherStart; i < otherEnd; i++) columns[i] = wrap(east.center + i - otherStart, width);
  fillValley(columns, otherEnd, period, west, width);
  return (worldX: number) => columns[wrap(Math.floor(worldX - origin), period)];
}

export function mountainPanorama(frameLeft: number, scale: number) {
  const foreground = ridgeColumns(near, frameLeft, scale);
  const background = ridgeColumns(far, frameLeft, scale);
  return (id: number, width: number) => {
    if ((id === 5 || id === 6) && width === near.width) return foreground;
    if (id === 7 && width === far.width) return background;
    return undefined;
  };
}
