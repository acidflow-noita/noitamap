import { NollaPrng } from '../telescope/starting-equipment/rng.js';

const f = Math.fround;
const rngScale = 4.656612875e-10;

// The two 6-bit correction tables in Noita's weather noise generator are
// weighted sums of the bits. The fine correction accumulates in float32.
const coarseWeights = [0.07441038, 0.01016125, 0.00013798, 0.00159219, -0.00009513, 0.00045761];
const fineWeights = [0.000110875, 0.0002830625, -0.0000975625, 0.0000485, -0.000030375, 0.0001260625];
const coarse = Float32Array.from({ length: 64 }, (_, bits) =>
  coarseWeights.reduce((sum, weight, bit) => sum + ((bits >> bit) & 1 ? weight : -weight), -3));
const fine = Float32Array.from({ length: 64 }, (_, bits) =>
  fineWeights.reduce((sum, weight, bit) => f(sum + f((bits >> bit) & 1 ? weight : -weight)), 0));

// WorldState's 1D pink-noise table (noita.exe 0x8734b0, 0x873b50).
// The running sum is stored as the bits of a positive float near 3.
function weatherNoise(seed: number) {
  const table = new Float32Array(1024);
  const sumBits = new Uint32Array([0x40400000]);
  const sum = new Float32Array(sumBits.buffer);
  // CVTTSD2SI returns INT_MIN for an unsigned seed outside the signed range.
  let random = seed > 0x7fffffff ? -0x80000000 : seed;
  let levels = 0x4cccc;
  let previous = levels;
  for (let i = 0; i < table.length; i++) {
    const bit = i ? 0x40000 >>> (31 - Math.clz32(i & -i)) : 0;
    previous = (previous & ~bit) | (levels & bit);
    if (random < 0) levels ^= bit;
    random = (random << 1) ^ (random < 0 ? 0x46000001 : 0);
    table[i] = f(sum[0] + coarse[random & 63]) + fine[(random >>> 6) & 63];
    sumBits[0] += levels - previous;
  }
  function value(index: number) {
    const sample = table[index & 1023];
    return index & 1024 ? -sample : sample;
  }
  return (frequency: number) => {
    const position = f(f(seed) * f(frequency)); // time_total is zero on initialization
    const index = Math.floor(position);
    const fraction = f(position - index);
    const blend = f(f(3 - 2 * fraction) * f(fraction * fraction));
    const left = value(index);
    return f(left + f(f(value(index + 1) - left) * blend));
  };
}

// The scene constructor (0x8896e0) takes two draws from the shared game RNG.
// Freeze one reproducible sample per seed. The actual draw position also
// depends on what happened before the game opened this scene.
function startingCloudHeights(seed: number) {
  let state = seed;
  const next = (min: number, max: number) => {
    state = (Math.imul(state, 214013) + 2531011) >>> 0;
    const unit = f(((state >>> 16) & 0x7fff) / 32767);
    return f(f(min) + f(unit * f(f(max) - f(min))));
  };
  // data/global/weather_config.xml, clouds_01/02_offset_y_min/max
  return { startCloud1Y: next(-5, 74), startCloud2Y: next(36.4, 127) };
}

function worldClock(seed: number, introHasPlayed: boolean) {
  // WorldState initialization at 0xc41ce0 draws four warm-up values.
  // A returning player consumes one further draw to pick the gradient flag.
  const initial = seed - 1.1;
  const rng = new NollaPrng(Math.trunc(initial >= 2147483647 ? initial / 2 : initial));
  const next = () => {
    rng.Next();
    return f(rng.Seed * rngScale);
  };
  // The constructor has already consumed the first of the four.
  next();
  next();
  next();
  const noGradient = introHasPlayed && next() <= f(0.9);
  return { time: next(), noGradient };
}

function randomSequence(seed: number, x: number, y: number) {
  const rng = new NollaPrng(0);
  return (min = 0, max = 1) => {
    rng.SetRandomSeed(seed, x, y++);
    rng.Next();
    return f(f(min) + f(f(rng.Seed * rngScale) * f(f(max) - f(min))));
  };
}

const rainTypes = [
  ['slime', 0.0001], ['acid', 0.0002], ['blood', 0.001], ['rain_heavy', 0.05], ['rain', 1],
] as const;

type Precipitation = 'clear' | 'snow' | 'slush' | typeof rainTypes[number][0];

// data/scripts/init.lua::weather_init uses two independent procedural streams.
// Snow is keyed by both the world seed and the real UTC day/hour (even in a Daily).
function precipitation(seed: number, observedAt: Date) {
  const next = randomSequence(seed, 7893434, 3458934);
  const clockX = observedAt.getUTCHours() + observedAt.getUTCDate();
  const clock = randomSequence(seed, clockX, clockX + 1);
  const month = observedAt.getUTCMonth() + 1;
  let type: Precipitation = 'clear';
  if ((month >= 12 || month <= 2) && clock() <= 1 / 12) {
    type = clock() <= 0.25 ? 'slush' : 'snow';
  } else if (next() <= 1 / 15) {
    type = rainTypes.find(([, chance]) => next() <= chance)![0];
  }
  if (type === 'clear') return { type, fog: 0, clouds: 0 };
  const fog = next(0.3, 0.85);
  return { type, fog, clouds: Math.max(fog, next()) };
}

/** Newly initialized world state. A continuing save can have its own clock. */
export function startingSky(seed: number, ngPlus: number, observedAt: Date, introHasPlayed = true) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isInteger(ngPlus) || ngPlus < 0 || !Number.isFinite(observedAt.getTime())) {
    throw new RangeError('Starting sky needs a world seed, NG+ count and valid observation time');
  }
  const noise = weatherNoise(seed);
  const weather = precipitation((seed + ngPlus) >>> 0, observedAt);
  const seedByte = seed & 255;
  const threshold = seedByte === 11 ? 0.5 : seedByte < 9 ? 0.75 : 1;
  // 0xc40ff0 combines native atmospheric noise and Lua precipitation targets.
  const amount = (frequency: number, cutoff: number, gain: number) =>
    Math.min(1, Math.max(0, f(f(noise(frequency) - f(threshold * f(cutoff))) * f(gain))));
  const cloudHeight = f(noise(0.01) + 0.5);
  return {
    ...worldClock(seed, introHasPlayed),
    ...startingCloudHeights(seed),
    type: weather.type,
    fog: Math.max(weather.fog, amount(0.0211, 0.14, 4)),
    clouds: Math.max(weather.clouds, amount(0.007151, 0.1, 8.1)),
    cloudLayer1Y: f(f(cloudHeight * 127) - 27),
    cloudLayer2Y: f(f(cloudHeight * 285) - 100),
  };
}

export type StartingSky = ReturnType<typeof startingSky>;
