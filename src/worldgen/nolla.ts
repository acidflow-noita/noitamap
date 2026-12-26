/**
 * Numeric gameplay RNG used by the page, workers and offline rendering.
 * See native/worldgen/src/nolla.rs for the integer-site batch equivalent.
 * The legacy inspection methods below are retained from Lymm's MIT-licensed
 * noita-telescope. See ../telescope/starting-equipment/LICENSE.txt.
 */

const MODULUS = 2147483647;
const UINT_MAX = 4294967295;

// Division truncates toward zero for negative seeds. For magnitude <=
// 2^32 - 1 the difference is 16807 * remainder - 2836 * quotient.
// Both terms have the same sign and each fits i32. The low product words
// therefore recover the signed difference exactly, even at the endpoints.
function step(n: number): number {
  const q = (n / 127773) | 0;
  const value = (Math.imul(16807, n) - Math.imul(MODULUS, q)) | 0;
  return value > 0 ? value : value + MODULUS;
}

// The public state is assignable. Retain arbitrary large states and the
// original non-finite-input exceptions outside the fast integer path.
function wideStep(value: number): number {
  const integer = Math.floor(value);
  if (integer >= -UINT_MAX && integer <= UINT_MAX) return step(integer);
  const n = BigInt(integer);
  const result = 16807n * n - 2147483647n * (n / 127773n);
  return Number(result > 0n ? result : result + 2147483647n);
}

function coordinateY(x: number, y: number, ex: number): number {
  const factor = Math.abs(y) >= 102400 || Math.abs(x) <= 1 ? 134217727 : y * 3483.328 + ex;
  return (y * factor) >>> 0;
}

const _dv = new DataView(new ArrayBuffer(8));

export class NollaPrng {
  declare Seed: number;

  constructor(seed: number) {
    this.Seed = seed;
    this.Next();
  }

  // Subtractions may temporarily exceed 32 bits. Each xor narrows the
  // result and logical shifts read the corresponding unsigned word.
  static Helper2(x: number, y: number, seed: number): number {
    x |= 0;
    y |= 0;
    seed |= 0;
    x = (x - y - seed) ^ (seed >>> 13);
    y = (y - x - seed) ^ (x << 8);
    seed = (seed - x - y) ^ (y >>> 13);
    x = (x - y - seed) ^ (seed >>> 12);
    y = (y - x - seed) ^ (x << 16);
    seed = (seed - x - y) ^ (y >>> 5);
    x = (x - y - seed) ^ (seed >>> 3);
    y = (y - x - seed) ^ (x << 10);
    return ((seed - x - y) ^ (y >>> 15)) >>> 0;
  }

  SetRandomFromWorldSeed(seed: number): void {
    this.Seed = seed >= MODULUS ? seed * 0.5 : seed;
  }

  FirstPart(world: number, x: number, y: number) {
    const salt = world ^ 0x93262e6f;
    x += salt & 4095;
    y += (salt >>> 12) & 4095;
    const e = (x * 134217727) >>> 0;
    return { e, f: coordinateY(x, y, e) };
  }

  SetRandomSeed(world: number, x: number, y: number): void {
    // The mixing function treats world+NG as one 32-bit word.
    const { e, f } = this.FirstPart(world, x, y);
    const unit = NollaPrng.Helper2(e, f, world) / UINT_MAX;
    // Preserve the two floating-point operations in order. A precomputed
    // ratio can change an integer seed by one before the first draw.
    let state = (unit * 2147483639 + 1) | 0;
    for (let left = world & 3; left >= 0; left--) state = step(state);
    this.Seed = state;
  }

  Next(): number {
    const n = this.Seed;
    this.Seed = (n | 0) === n ? step(n | 0) : wideStep(n);
    return this.Seed / MODULUS;
  }

  NextU(): number {
    this.Next();
    // NextU and Next use different multipliers.
    return (this.Seed * 4.656612875e-10 * 2147483645) >>> 0;
  }

  Prev(): number {
    const n = BigInt(Math.floor(this.Seed));
    const result = (1407677000n * n) % 2147483647n;
    this.Seed = Number(result > 0n ? result : result + 2147483647n);
    return this.Seed / MODULUS;
  }

  Random(low: number, high: number): number {
    return low + Math.floor((high + 1 - low) * this.Next());
  }

  ProceduralRandomStupid(world: number, x: number, y: number): number {
    this.SetRandomSeed(world, x, y);
    return this.Seed / MODULUS;
  }

  ProceduralRandom(world: number, x: number, y: number): number {
    this.SetRandomSeed(world, x, y);
    return this.Next();
  }

  ProceduralRandomi(world: number, x: number, y: number, low: number, high: number): number {
    this.SetRandomSeed(world, x, y);
    return this.Random(low, high);
  }

  getDistribution(mean: number, sharpness: number, baseline: number): number {
    for (let attempt = 0; attempt < 100; attempt++) {
      const candidate = this.Next(),
        roll = this.Next();
      const distance = Math.abs(candidate - mean);
      if (roll < (1 - distance) * baseline) return candidate;
      if (distance < 0.5) {
        // This rounded constant is part of the gameplay distribution.
        const weight = Math.sin((0.5 - mean + candidate) * 3.1415);
        if (Math.pow(weight, sharpness) > roll) return candidate;
      }
    }
    console.log(
      'getDistribution failed to find a value after 100 iterations, returning last value. (',
      mean,
      sharpness,
      baseline,
      ')',
    );
    return this.Next();
  }

  RandomDistribution(low: number, high: number, mean: number, sharpness: number): number {
    if (sharpness == 0) return this.Random(low, high);
    const width = high - low;
    const weight = this.getDistribution((mean - low) / width, sharpness, 0.005);
    return low + Math.round(weight * width);
  }

  RandomDistributionF(low: number, high: number, mean: number, sharpness: number): number {
    const width = high - low;
    if (sharpness == 0) return low + width * this.Next();
    const weight = this.getDistribution((mean - low) / width, sharpness, 0.005);
    return low + weight * width;
  }

  // Existing public inspection API, outside the generator's hot path.
  static f2i(val: number) {
    _dv.setFloat64(0, val, true);
    return _dv.getBigUint64(0, true);
  }

  static i2f(val: bigint) {
    _dv.setBigUint64(0, val, true);
    return _dv.getFloat64(0, true);
  }

  static Helper1(r: number) {
    let e = NollaPrng.f2i(r);
    const upper = Number((e >> 32n) & 0x7fffffffn);

    if (upper < 0x7ff00000 && r >= -9.223372036854776e18 && r < 9.223372036854776e18) {
      e &= 0x7fffffffffffffffn;
      let s = NollaPrng.i2f(e);
      let i = 0n;
      if (s !== 0.0) {
        let f = (e & 0xfffffffffffffffn) | 0x0010000000000000n;
        let h = f >> (0x433n - (e >> 52n));
        let exp = (e >> 32n) >> 20n;
        let j = exp > 0x433n ? -1n : 0n;

        i = (j << 32n) | (j & 0xffffffffn);

        let s_int = BigInt(Math.floor(s));
        let shift = (s_int >> 52n) - 0x433n;
        if (shift < 0n) shift = 0n;

        i = (~i & h) | ((f << shift) & i);
        let eq = r === s ? -1n : 0n;
        i = (~eq & -i) | (i & eq);
      }
      return Number(i & 0xffffffffn);
    }
    return 0; // Error fallback
  }

  InvertFinalSeed(targetSeed: number, ws: number) {
    this.Seed = targetSeed;
    console.log('Starting GetPosition with targetSeed: ', targetSeed, ' ws: ', ws);

    // 1. Revert the "Next" calls based on ws % 4
    let h = ws & 3;
    while (h >= 0) {
      // h >= 0 because there's always one initial Next() in constructor
      this.Prev();
      h--;
    }
    let t = this.Seed; // This is the 't' from SetRandomSeed
    console.log('After reverting Next calls, T: ', t);
    return t;
  }

  FindPotentialGs(t: number) {
    // 2. Invert the 't' calculation to find potential 'g' values
    // Since t = ~g / 2, we check values around 2t and 2t+1
    let potentialGs = [];
    for (let g_cand = (t << 1) >>> 0; g_cand <= ((t << 1) + 100) >>> 0; g_cand++) {
      if (this.TestG(g_cand) === t) {
        potentialGs.push(g_cand);
        console.log('Potential G: ', g_cand);
      }
    }
    return potentialGs;
  }

  // Helper to check if a candidate G produces the target T
  TestG(g: number) {
    const diddle = [0, 4, 6, 25, 12, 39, 52, 9, 21, 64, 78, 92, 104, 118, 18, 32, 44];
    const magic = 252645135;
    let t = g;
    t = (t + (g < 2147483648 ? 1 : 0) + (g === 0 ? 1 : 0)) >>> 0;
    t = (t - Math.floor(g / magic)) >>> 0;
    let idx = Math.floor(g / magic);
    if (idx >= 0 && idx < diddle.length) {
      if (g % magic < diddle[idx] && (g < 0xc3c3c3c3 + 4 || g >= 0xc3c3c3c3 + 62)) {
        t = (t + 1) >>> 0;
      }
    }
    t = (t + (g > 0x80000000 ? 1 : 0)) >>> 1;
    t = (t + (g === 0xffffffff ? 1 : 0)) >>> 0;
    return t;
  }

  FindCoordinates(targetSeed: number, ws: number, xRange: number) {
    // 1. Get the 't' value from the target seed (the state before Next calls)
    let t = this.InvertFinalSeed(targetSeed, ws);

    // 2. Get potential 'g' values (usually 1 or 2)
    let potentialGs = this.FindPotentialGs(t);

    // 3. For each potential 'g', try to find (x, y) pairs that produce it
    let coords = [];
    for (let x = -xRange; x <= xRange; x++) {
      if (x % 1000 == 0) {
        console.log(`Checking x: ${x} / ${xRange}`);
      }
      for (let y = -xRange; y <= xRange; y++) {
        let { e, f } = this.FirstPart(ws, x, y);
        let g = NollaPrng.Helper2(e, f, ws);
        if (potentialGs.includes(g)) {
          coords.push({ x, y });
          console.log(`Found potential coordinates: (${x}, ${y}) for G: ${g}`);
        }
      }
    }
    return coords;
  }

  SearchForCoordinates(targetSeeds: number | number[] | Uint32Array, ws: number, xRange: number, yRange: number) {
    if (typeof targetSeeds !== 'number' && targetSeeds.length === 0) return [];
    // Convert single target to array if needed
    if (typeof targetSeeds === 'number') {
      targetSeeds = [targetSeeds];
    }
    // Convert to lookup set for faster checks
    const targetSet = new Set(targetSeeds);
    let foundCoords = [];
    for (let x = -xRange; x <= xRange; x++) {
      if (x % 1000 == 0) {
        console.log(`Checking x: ${x} / ${xRange}`);
      }
      for (let y = -yRange; y <= yRange; y++) {
        this.SetRandomSeed(ws, x, y);
        let s = this.Seed;
        if (targetSet.has(s)) {
          foundCoords.push({ x, y, s });
          console.log(`Found potential coordinates: (${x}, ${y}) for Seed: ${s}`);
        }
      }
    }
    return foundCoords;
  }
}
