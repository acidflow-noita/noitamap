import { NollaPrng } from '../telescope/starting-equipment/rng.js';

const f = Math.fround;
const rngScale = 4.656612875e-10;
export const skyReferenceFrame = 300;
const timestep = f(1 / 60), clockTick = f(timestep * f(0.0015));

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
  return (frequency: number, elapsed: number) => {
    const position = f(f(f(seed) + f(elapsed * 100)) * f(frequency)); // 0xc41008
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
type WetType = Exclude<Precipitation, 'clear'>;
// data/scripts/init.lua, expressed in 60 Hz game ticks. Colors come from the
// material graphics and, for textured particles, their source textures.
const rainSettings = {
  snow:       { min: 1, max: 4, duration: -1,    color: '#a6c2d8',   material: 'snow' },
  slush:      { min: 3, max: 5, duration: 14400, color: '#859bad',   material: 'slush' },
  rain:       { min: 4, max: 7, duration: 14400, color: '#376259a0', material: 'water' },
  rain_heavy: { min: 10, max: 15, duration: 7200, color: '#376259a0', material: 'water' },
  blood:      { min: 10, max: 15, duration: 7200, color: '#830000aa', material: 'blood' },
  acid:       { min: 10, max: 15, duration: 7200, color: '#00ed324b', material: 'acid' },
  slime:      { min: 1, max: 4, duration: 7200, color: '#a22a73bf', material: 'slime' },
} as const satisfies Record<WetType, object>;

export interface RainSettings {
  type: WetType;
  material: string;
  color: string;
  perTick: number;
  duration: number;
  long: boolean;
  speedMin: number;
  speedMax: number;
  gravity: number;
  liquid: boolean;
}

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
  if (type === 'clear') return { type, fog: 0, clouds: 0, rain: null };
  const fog = next(0.3, 0.85);
  const clouds = Math.max(fog, next());
  const { color, material, duration, min, max } = rainSettings[type];
  const liquid = type !== 'snow' && type !== 'slush';
  const long = next() <= (liquid ? 1 : 0.5);
  // The game's LuaJIT lua_tointeger adds 1.5 * 2^52 and reads the low
  // word, rounding the positive Lua number to nearest with ties to even.
  const count = next(min, max);
  const perTick = (count + 6755399441055744) - 6755399441055744;
  const rain: RainSettings = { type, color, material, duration, long,
    perTick, speedMin: liquid ? 200 : 30,
    speedMax: liquid ? 220 : 60, gravity: liquid ? 200 : 10, liquid };
  return { type, fog, clouds, rain };
}

export function startingPrecipitation(seed: number, ngPlus: number, observedAt: Date) {
  return precipitation((seed + ngPlus) >>> 0, observedAt).rain;
}

/** WorldState +0x70 is the wind used by GameEmitRainParticles. */
export function precipitationWind(seed: number) {
  return windFromNoise(weatherNoise(seed));
}

function windFromNoise(noise: ReturnType<typeof weatherNoise>) {
  let speed = 2, elapsed = 0, wind = 0, tick = 0;
  const update = () => {
    const target = f(noise(0.0111, elapsed) * 60);
    speed = f(speed + f(f(target - speed) * f(0.01)));
  };
  update();
  return (frame: number) => {
    // After a long absence the discarded speed contributes less than one
    // float ULP. Avoid simulating every frame the tab spent zoomed out.
    if (frame - tick > 2048) {
      tick = frame - 2048;
      elapsed = f(tick * clockTick);
    }
    while (tick < frame) {
      wind = f(speed * timestep);
      elapsed = f(elapsed + clockTick);
      update();
      tick++;
    }
    return wind;
  };
}

// 0xc430d8 checks the local calendar for the Finnish midsummer event.
// Our reproducible snapshot uses the bake's UTC date for that calendar.
const midsummerDays = [25, 24, 23, 21, 20, 19, 25, 23, 22, 21, 20, 25, 24, 23, 22, 20, 19, 25, 24];

/** A new world's frozen opening. Frame zero samples the unadvanced constructor. */
export function startingSky(seed: number, ngPlus: number, observedAt: Date, introHasPlayed = true, frame = skyReferenceFrame) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff ||
      !Number.isInteger(ngPlus) || ngPlus < 0 || !Number.isFinite(observedAt.getTime()) || !Number.isSafeInteger(frame) || frame < 0) {
    throw new RangeError('Invalid starting sky seed, NG+ count, observation time or frame');
  }
  const noise = weatherNoise(seed);
  const weather = precipitation((seed + ngPlus) >>> 0, observedAt);
  const seedByte = seed & 255;
  const threshold = seedByte === 11 ? 0.5 : seedByte < 9 ? 0.75 : 1;
  let elapsed = 0;
  const amount = (frequency: number, cutoff: number, gain: number) =>
    Math.min(1, Math.max(0, f(f(noise(frequency, elapsed) - f(threshold * f(cutoff))) * f(gain))));
  const approach = (current: number, target: number) => {
    const difference = f(target - current);
    return Math.abs(difference) > f(0.005) ? f(current + f(f(difference * timestep) * f(0.2))) : current;
  };
  // 0xc41fd1 initializes live values from natural noise. Lua sets its
  // precipitation targets on the first update; smoothing uses the previous
  // target, then 0xc4332e recomputes that target from the elapsed world clock.
  let fog = amount(0.0211, 0.14, 4), clouds = amount(0.007151, 0.1, 8.1);
  let fogTarget = fog, cloudsTarget = clouds;
  const clock = worldClock(seed, introHasPlayed);
  let time = clock.time;
  const year = Math.max(0, Math.min(midsummerDays.length - 1, observedAt.getUTCFullYear() - 2021));
  const midsummer = observedAt.getUTCMonth() === 5 && observedAt.getUTCDate() === midsummerDays[year];
  const initialHeights = startingCloudHeights(seed);
  let cloud1Y = initialHeights.startCloud1Y, cloud2Y = initialHeights.startCloud2Y;
  const wind = windFromNoise(noise);
  let cloudDrift = 0;
  let cloudHeight = f(noise(0.01, elapsed) + 0.5);
  for (let tick = 0; tick < frame; tick++) {
    // 0x8897e0 integrates WorldState wind. Freeze the midpoint of Noita’s
    // shared-RNG speed multiplier (1 to 1.5) for this single map snapshot.
    const w = wind(tick + 1), blend = Math.min(1, Math.max(0, w));
    const drift = -(0.4 * w + (0.1 * w - 0.4 * w) * blend);
    cloudDrift = f(cloudDrift + f(drift * 1.25));
    elapsed = f(elapsed + clockTick);
    time = f(time + clockTick);
    if (time >= 1) time = f(time - 1);
    if (midsummer) time = time <= 0.5 ? f(f(time * 2) * f(0.2)) : f(f(f(f(time - 0.5) * 2) * f(0.2)) + f(0.8));
    fog = approach(fog, fogTarget);
    clouds = approach(clouds, cloudsTarget);
    fogTarget = Math.max(weather.fog, amount(0.0211, 0.14, 4));
    cloudsTarget = Math.max(weather.clouds, amount(0.007151, 0.1, 8.1));
    cloudHeight = f(noise(0.01, elapsed) + 0.5);
    // Gameplay sends the first cloud height target to both ordinary sheets
    // (0x6f1d40). The renderer eases their independent initial positions.
    const cloudY = f(f(cloudHeight * 127) - 27);
    cloud1Y = f(cloud1Y + f(f(cloudY - cloud1Y) * f(1 / 600)));
    cloud2Y = f(cloud2Y + f(f(cloudY - cloud2Y) * f(1 / 600)));
  }
  return {
    time, elapsed, frame, noGradient: clock.noGradient, type: weather.type, precipitation: weather.rain,
    fog, clouds, fogTarget, cloudsTarget,
    ...initialHeights, cloud1Y, cloud2Y, cloudDrift,
    cloudLayer1Y: f(f(cloudHeight * 127) - 27),
    cloudLayer2Y: f(f(cloudHeight * 285) - 100),
  };
}

export type StartingSky = ReturnType<typeof startingSky>;
