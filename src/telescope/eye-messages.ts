import type { GenerationResult, POI } from './telescope-adapter';

// Telescope's eye_messages.js HAS_BACKGROUND, keyed by biome RGB. Keep this
// module DOM-free so generation workers and old Daily metadata use one rule.
const backgrounds = new Set([
  0x2dc010, 0x33e311, 0x008040, 0xc00020, 0x50eed7, 0x14eed7, 0x0da899, 0x775ddb,
  0x3d3d3d, 0x684c4c, 0xb8a928, 0x3f3d3e, 0x42244d, 0x008080, 0x018080, 0x028080,
  0x208080, 0x224060, 0x214060, 0x234060, 0x408080, 0x418080, 0x428080, 0x438080,
  0xc08080, 0xc08082, 0xff8080, 0x3d5ab2, 0x93cb5c, 0x3d5a5b, 0x6dcba2, 0x6dcb28,
  0x93cb4c, 0x93cb4d, 0x93cb4e, 0x93cb4f, 0x93cb5a, 0x99cb4c, 0x99cb4d, 0x99cb4e,
  0x99cb4f, 0x99cb5a, 0x3d5a52, 0x3d5a51, 0x3d5a50, 0xf0d517, 0x5a9628, 0xf7cf8d,
  0x1133f1, 0x1158f1, 0x1133f3, 0x11a3fc, 0x006b1e, 0x364d24, 0x085b77, 0x39401a,
  0x39401b, 0x39401c, 0x39401d, 0x36d5c9, 0x6db55a, 0x6db55b, 0x6db55c, 0x6db55d,
  0x6db55e, 0x6db55f, 0x5f8fab,
]);
const rows = { E1: 8, E2: 10, E3: 12, E4: 10, E5: 10, W1: 8, W2: 8, W3: 10, W4: 10 };
type Eye = { code: keyof typeof rows; x: number; y: number; width: number; height: number; name: string };
type Input = Pick<GenerationResult, 'gameMode' | 'worldSize' | 'biomeData'> &
  Partial<Pick<GenerationResult, 'seed' | 'parallelWorlds'>>;

/** Adapted from Lymms Binoculars by Gonzo and chillie-ilya's web calculator
 * https://github.com/chillie-ilya/lymms-binoculars-web
 * Binoculars coordinates are the upper-left corner, in world pixels.
 * The first four draws select both worlds. Rejections advance the same
 * stream. NG+ uses the generated biome cells, which can change every run. */
export function eyeMessages({ seed, gameMode, worldSize, biomeData, parallelWorlds }: Input) {
  const east: Eye[] = [], west: Eye[] = [];
  const pixels = biomeData?.pixels;
  if (seed == null || gameMode === 'nightmare' || ![64, 70].includes(worldSize) ||
      pixels?.length !== worldSize * 48 || !parallelWorlds?.some(pw => Math.abs(pw) === 1)) return { east, west };
  // The release executable converts the XOR result to an unsigned double
  // before halving it. JavaScript XOR alone gives a negative high-bit seed.
  let state = (seed ^ 0xe4bc7e0) >>> 0;
  if (state >= 2147483647) state = Math.floor(state / 2);
  function draw(size: number) {
    // The integer product fits exactly in a double.
    state = (16807 * state) % 2147483647;
    if (state <= 0) state += 2147483647;
    return Math.floor(state * 4.656612875e-10 * size);
  }
  draw(1);
  for (let number = 1; number <= 5; number++) {
    for (let attempt = 0; attempt < 1000; attempt++) {
      const col = draw(worldSize), row = draw(48);
      if (row >= 48 || col >= worldSize || !backgrounds.has(pixels[row * worldSize + col] & 0xffffff)) continue;
      for (const pw of [1, -1]) {
        if (!parallelWorlds.includes(pw) || (pw === -1 && number === 5)) continue;
        const side = pw === 1 ? east : west;
        const code = ((pw === 1 ? 'E' : 'W') + number) as keyof typeof rows;
        const x = (col + (pw - 0.5) * worldSize) * 512 + 48, y = (row - 14) * 512 + 64;
        const prior = side.find(eye => eye.x === x && eye.y === y);
        if (prior) prior.name += ', ' + code;
        // Exclude the transparent right and bottom margins from the hit box.
        else side.push({ code, x, y, width: 473, height: rows[code] * 6 + 1, name: 'Eye Message ' + code });
      }
      break;
    }
  }
  return { east, west };
}

/** Append after existing POIs to preserve all links in older snapshots. */
export function withEyeMessages<T extends Input & { poisByPW: Record<string, POI[]> }>(world: T): T {
  const eyes = eyeMessages(world);
  if (!eyes.east.length && !eyes.west.length) return world;
  const poisByPW = { ...world.poisByPW };
  for (const [key, messages] of [['1,0', eyes.east], ['-1,0', eyes.west]] as const) {
    const group = poisByPW[key];
    if (!group || !messages.length) continue;
    const targets = messages.map(({ code, x, y, width, height, name }) => ({
      id: 'd-eye-' + code, type: 'eye_message', code, name, clickOnly: true, width, height,
      x: x + width / 2, y: y + height / 2, wiki: 'https://noita.wiki.gg/wiki/Eye_Messages',
    }));
    poisByPW[key] = group.filter(p => p.type !== 'eye_message').concat(targets);
  }
  return { ...world, eyes, poisByPW };
}
